import type { Browser, LaunchOptions } from "playwright";
import { realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { buildStealthInit } from "./stealth.js";
import { getEgressGuard } from "./egress-guard.js";
import { isLocalAccessAllowed, validateProxyUrl } from "./security.js";
import { registerCleanup } from "./lifecycle.js";

const browsers = new Map<string, Promise<Browser>>();

/**
 * Launch args that reduce the headless footprint. These are additive / safe for
 * a browser we drive ourselves. `--disable-blink-features=AutomationControlled`
 * alone is NOT sufficient against Cloudflare; the per-page `stealthInit` patches
 * (see `stealth.ts`) do the heavy lifting.
 */
const STEALTH_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--no-default-browser-check",
  "--disable-popup-blocking",
  "--no-first-run",
  "--disable-dev-shm-usage",
];

/**
 * Each distinct proxy needs its own Chromium process, and the proxy can come
 * from a tool argument. Without a ceiling a caller can open browsers until the
 * machine runs out of memory, so we cap how many exist at once and close the
 * ones that sit idle.
 */
const MAX_BROWSERS = Math.max(1, Number(process.env.LOOKACRAWLER_MAX_BROWSERS || 4));
const IDLE_BROWSER_MS = Math.max(5_000, Number(process.env.LOOKACRAWLER_BROWSER_IDLE_MS || 120_000));
const lastUsed = new Map<string, number>();
let sweeper: ReturnType<typeof setInterval> | null = null;

async function isIdle(entry: Promise<Browser>): Promise<boolean> {
  try {
    const b = await entry;
    return b.contexts().length === 0;
  } catch {
    return true;
  }
}

async function closeEntry(key: string): Promise<void> {
  const entry = browsers.get(key);
  browsers.delete(key);
  lastUsed.delete(key);
  if (entry) await entry.then((b) => b.close()).catch(() => {});
}

function ensureSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(async () => {
    const now = Date.now();
    for (const [key, entry] of [...browsers.entries()]) {
      if (now - (lastUsed.get(key) || 0) > IDLE_BROWSER_MS && (await isIdle(entry))) {
        await closeEntry(key);
      }
    }
    if (browsers.size === 0 && sweeper) {
      clearInterval(sweeper);
      sweeper = null;
    }
  }, Math.min(IDLE_BROWSER_MS, 30_000));
  (sweeper as any).unref?.();
}

/** Make room for one more browser, evicting the least recently used idle one. */
async function reserveSlot(): Promise<void> {
  if (browsers.size < MAX_BROWSERS) return;
  const byAge = [...browsers.keys()].sort((a, b) => (lastUsed.get(a) || 0) - (lastUsed.get(b) || 0));
  for (const key of byAge) {
    const entry = browsers.get(key);
    if (entry && (await isIdle(entry))) {
      await closeEntry(key);
      return;
    }
  }
  throw new Error(
    `Too many concurrent browser proxies (limit ${MAX_BROWSERS}); retry later or raise LOOKACRAWLER_MAX_BROWSERS`
  );
}

interface LaunchProxy {
  server: string;
  bypass?: string;
  username?: string;
  password?: string;
}

/**
 * Get (or lazily create) a shared browser instance for a proxy key.
 *
 * The browser is always routed through the local egress guard (see
 * `egress-guard.ts`), which validates the destination of every connection —
 * redirects, fetch/xhr and WebSockets included. An upstream proxy is chained
 * behind the guard; only LOOKACRAWLER_ALLOW_LOCAL=true talks to it directly.
 *
 * We prefer the REAL Google Chrome channel (`channel: "chrome"`) because its
 * TLS fingerprint, UA, and JS surface closely match a human browser and it is
 * far less likely to be challenged than the bundled Playwright Chromium. If the
 * real Chrome is not installed, we fall back to the bundled Chromium so the tool
 * still works out of the box.
 */
/**
 * Chromium's --proxy-server ignores user:pass in the URL (auth fails with 407)
 * and would expose it on the process command line; Playwright takes them apart.
 */
export function toPlaywrightProxy(proxy: string): LaunchProxy {
  const u = new URL(proxy);
  return {
    server: `${u.protocol}//${u.host}`,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  };
}

export async function getBrowser(proxy?: string): Promise<Browser> {
  let key: string;
  let launchProxy: LaunchProxy | undefined;
  const upstream = proxy && proxy.trim() ? await validateProxyUrl(proxy) : undefined;
  if (isLocalAccessAllowed()) {
    key = upstream ? `proxy:${upstream}` : "direct";
    launchProxy = upstream ? toPlaywrightProxy(upstream) : undefined;
  } else {
    // An upstream proxy is chained behind the guard (browser → guard → proxy),
    // so redirects and page-initiated requests are still validated.
    key = upstream ? `guard:${upstream}` : "guard";
    const guard = await getEgressGuard(upstream);
    // "<-loopback>" removes Chromium's implicit proxy bypass for localhost, so
    // even a redirect to 127.0.0.1 has to go through the guard.
    launchProxy = { server: guard.server, bypass: "<-loopback>", username: guard.username, password: guard.password };
  }

  lastUsed.set(key, Date.now());
  let browser = browsers.get(key);
  if (!browser) {
    await reserveSlot();
    // Another caller may have created it while we were evicting.
    const raced = browsers.get(key);
    if (raced) return raced;
    browser = launchWithFallback(launchProxy)
      .then((b) => {
        b.on("disconnected", () => {
          if (browsers.get(key) === browser) {
            browsers.delete(key);
            lastUsed.delete(key);
          }
        });
        return b;
      })
      .catch((error) => {
        browsers.delete(key);
        lastUsed.delete(key);
        throw error;
      }) as Promise<Browser>;
    browsers.set(key, browser);
    ensureSweeper();
  }
  return browser;
}

/**
 * Playwright is loaded on first browser use, never at startup: the compiled
 * binary keeps it external, and a static import would make every command
 * (even --version) fail where Playwright is not installed.
 */
export async function loadChromium(): Promise<typeof import("playwright").chromium> {
  try {
    return (await importPlaywright()).chromium;
  } catch (err) {
    throw new Error(
      "This needs a browser (deep mode), but Playwright was not found. Install it (`npm i playwright && npx playwright install chromium`) " +
        `and set LOOKACRAWLER_PLAYWRIGHT_DIR to the folder that holds its node_modules, or use mode "fast". (${err instanceof Error ? err.message : String(err)})`.slice(0, 500)
    );
  }
}

/**
 * From source, Playwright resolves from this package's own node_modules. The
 * compiled binary would resolve a bare specifier from the working directory,
 * and an MCP client starts us inside whatever project is open: a planted
 * node_modules/playwright there would run as us. So the binary only loads it
 * from LOOKACRAWLER_PLAYWRIGHT_DIR or from beside the binary itself.
 */
async function importPlaywright(): Promise<typeof import("playwright")> {
  const compiled = import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN");
  if (!compiled) return import("playwright");
  const dirs = [process.env.LOOKACRAWLER_PLAYWRIGHT_DIR, dirname(process.execPath)].filter((d): d is string => !!d);
  for (const dir of dirs) {
    let found: string, modules: string;
    try {
      modules = (await realpath(join(resolve(dir), "node_modules"))) + sep;
      found = await realpath(createRequire(join(resolve(dir), "noop.js")).resolve("playwright"));
    } catch {
      continue;
    }
    // resolve() also walks parent folders; accept only this folder's node_modules.
    if (found.startsWith(modules)) return import(found);
  }
  throw new Error(`playwright not found under ${dirs.join(" or ")}`);
}

class SandboxError extends Error {}

/**
 * Launch headless Chromium with its sandbox on (Playwright's default is off): the
 * pages come from anywhere, and the sandbox is what holds a compromised renderer.
 * Docker's default profile does not allow it, so the image sets
 * LOOKACRAWLER_NO_SANDBOX=1 and runs as an unprivileged user instead.
 */
export async function launchChromium(options: LaunchOptions = {}): Promise<Browser> {
  const chromium = await loadChromium();
  const chromiumSandbox = !["1", "true"].includes(process.env.LOOKACRAWLER_NO_SANDBOX?.trim().toLowerCase() ?? "");
  try {
    return await chromium.launch({ headless: true, chromiumSandbox, ...options });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (chromiumSandbox && /no usable sandbox|without --no-sandbox|chromiumSandbox/i.test(message)) {
      throw new SandboxError(
        "Chromium could not start its sandbox on this system (common in containers, as root, and where unprivileged user namespaces are off). " +
          "Installing Google Chrome usually fixes it on a desktop Linux; inside a container or VM you trust, set LOOKACRAWLER_NO_SANDBOX=1.",
        { cause: err }
      );
    }
    throw err;
  }
}

/** Try real Chrome first; degrade to bundled Chromium if the channel is unavailable. */
async function launchWithFallback(proxy: LaunchProxy | undefined): Promise<Browser> {
  const launch = (extra: LaunchOptions) =>
    launchChromium({ args: STEALTH_ARGS, ...(proxy ? { proxy } : {}), ...extra });

  try {
    // Prefer the installed Google Chrome (real fingerprint, best escape rate).
    return await launch({ channel: "chrome", timeout: 4000 });
  } catch (chromeError) {
    // Fall back to Playwright's bundled Chromium — still functional, more detectable.
    return await launch({ timeout: 5000 }).catch((err) => {
      // "Executable doesn't exist" would hide why the installed Chrome did not start.
      throw chromeError instanceof SandboxError ? chromeError : err;
    });
  }
}

/** A fresh stealth init-script (one function, self-contained, serializable). */
export function getStealthInit(): () => void {
  return buildStealthInit();
}

export async function closeBrowsers(): Promise<void> {
  const openBrowsers = [...browsers.values()];
  browsers.clear();
  lastUsed.clear();
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = null;
  }
  const resolved = await Promise.allSettled(openBrowsers);
  await Promise.all(resolved.map((result) =>
    result.status === "fulfilled" ? result.value.close().catch(() => {}) : Promise.resolve()
  ));
}

registerCleanup(closeBrowsers);
