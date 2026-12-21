import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyze, classifyFetchError, needsFetch, type AnalyzeDeps, type FetchOutcome } from "./analyze";
import { GeoStore } from "./store";

const root = join(import.meta.dir, "..");
const CONFIG = join(root, "examples/geo/acme.json");
const CAPTURES = join(root, "fixtures/geo/captures.json");
const NOW = Date.parse("2026-12-21T00:00:00Z");
const DAY = 86_400_000;

const tmp = mkdtempSync(join(tmpdir(), "geo-analyze-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const tmpFile = (name: string, body: string) => {
  const file = join(tmp, name);
  writeFileSync(file, body);
  return file;
};

const html = (name: string) => readFileSync(join(root, "fixtures/geo/pages", `${name}.html`), "utf8");
const SITE: Record<string, FetchOutcome> = {
  "https://reviews.example/best-tools": { status: "ok", html: html("listicle"), finalUrl: "https://reviews.example/best-tools" },
  "https://agencyblog.example/acme-vs-rival": { status: "ok", html: html("comparison"), finalUrl: "https://agencyblog.example/acme-vs-rival" },
  "https://rival.example/pricing": { status: "ok", html: html("product"), finalUrl: "https://rival.example/pricing" },
  "https://www.reddit.com/r/agency/comments/abc/": { status: "blocked" },
  "https://acme.example/features": { status: "http_404" },
};

function fakeDeps(store = new GeoStore(new Database(":memory:"))) {
  const fetched: string[] = [];
  const deps: AnalyzeDeps = {
    store: async () => store,
    fetchPage: async (url) => {
      fetched.push(url);
      if (url === "https://rival.example/pricing") throw new Error("socket hang up");
      return SITE[url] ?? { status: "error" };
    },
    bots: async () => ({ ok: false, status: "error", reason: "offline test" }),
  };
  return { deps, fetched, store };
}

describe("analyze", () => {
  test("ingests, fetches every URL in scope once, reports in Markdown", async () => {
    const { deps, fetched } = fakeDeps();
    const r = await analyze({ files: [CAPTURES], config: CONFIG, now: NOW }, deps);
    if (!r.ok || r.format !== "md") throw new Error(JSON.stringify(r));
    expect(fetched.sort()).toEqual(Object.keys(SITE).sort());
    expect(r.report).toContain("# GEO report: Acme (en-GB)");
    expect(r.report).toContain("| reviews.example/best-tools | 2 | 2 | Rival, Northwind |");
    expect(r.report).toContain("blocked 1, error 1, http_404 1");
    expect(r.report).toContain("Not checked: offline test");
    expect(r.skipped).toEqual([]);
    expect(r.persistent).toBe(true);
    expect(r.report).not.toContain("did not open");
  });

  test("an in-memory fallback store says so", async () => {
    const { deps } = fakeDeps(new GeoStore(new Database(":memory:"), false));
    const r = await analyze({ files: [CAPTURES], config: CONFIG, fetch: false, now: NOW }, deps);
    if (!r.ok || r.format !== "md") throw new Error(JSON.stringify(r));
    expect(r.persistent).toBe(false);
    expect(r.report).toContain("captures and pages from this run were not kept");
  });

  test("a device or directory is refused, never read", async () => {
    const { deps } = fakeDeps();
    expect(await analyze({ files: ["/dev/zero"], config: CONFIG, now: NOW }, deps)).toMatchObject({ ok: false, status: "error" });
    expect(await analyze({ files: [CAPTURES], config: "/dev/zero", now: NOW }, deps)).toMatchObject({ ok: false, status: "error" });
    expect(await analyze({ files: [CAPTURES], config: tmp, now: NOW }, deps)).toMatchObject({ ok: false, status: "error" });
  });

  test("a second run reuses stored pages and retries only transient failures", async () => {
    const first = fakeDeps();
    await analyze({ files: [CAPTURES], config: CONFIG, now: NOW }, first.deps);
    const second = fakeDeps(first.store);
    await analyze({ files: [], config: CONFIG, now: NOW + DAY }, second.deps);
    expect(second.fetched.sort()).toEqual(["https://rival.example/pricing", "https://www.reddit.com/r/agency/comments/abc/"]);
    const third = fakeDeps(first.store);
    await analyze({ files: [], config: CONFIG, now: NOW + 8 * DAY, maxAgeDays: 7 }, third.deps);
    expect(third.fetched).toHaveLength(5);
  });

  test("--no-fetch touches no network and skips the crawler section", async () => {
    const { deps, fetched } = fakeDeps();
    let botsCalled = false;
    deps.bots = async () => ((botsCalled = true), { ok: false, status: "error", reason: "x" });
    const r = await analyze({ files: [CAPTURES], config: CONFIG, fetch: false, format: "json", now: NOW }, deps);
    if (!r.ok || r.format !== "json") throw new Error(JSON.stringify(r));
    expect(fetched).toEqual([]);
    expect(botsCalled).toBe(false);
    expect(r.data.crawlerAccess).toBeNull();
    expect(r.data.notFetched).toEqual({ not_fetched_yet: 5 });
  });

  test("an unknown file alone is unknown_shape with the keys seen", async () => {
    const bad = tmpFile("chatgpt.json", JSON.stringify({ mapping: {}, title: "x", current_node: "n" }));
    const { deps } = fakeDeps();
    expect(await analyze({ files: [bad], config: CONFIG, now: NOW }, deps)).toEqual({
      ok: false,
      status: "unknown_shape",
      file: bad,
      seenKeys: ["mapping", "title", "current_node"],
    });
  });

  test("one bad file among good ones is skipped and named", async () => {
    const bad = tmpFile("broken.json", "{ not json");
    const { deps } = fakeDeps();
    const r = await analyze({ files: [bad, CAPTURES], config: CONFIG, fetch: false, now: NOW }, deps);
    if (!r.ok || r.format !== "md") throw new Error(JSON.stringify(r));
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0]).toMatchObject({ file: bad, status: "error" });
    expect(r.report).toContain("## Skipped files");
  });

  test("files over the size cap are refused before parsing", async () => {
    const previous = process.env.LOOKACRAWLER_GEO_MAX_HAR_MB;
    process.env.LOOKACRAWLER_GEO_MAX_HAR_MB = "0.0001";
    try {
      const { deps } = fakeDeps();
      const r = await analyze({ files: [CAPTURES], config: CONFIG, fetch: false, now: NOW }, deps);
      expect(r).toMatchObject({ ok: false, status: "error" });
      if (r.ok || r.status !== "error") throw new Error("expected an error");
      expect(r.reason).toContain("LOOKACRAWLER_GEO_MAX_HAR_MB");
    } finally {
      if (previous === undefined) delete process.env.LOOKACRAWLER_GEO_MAX_HAR_MB;
      else process.env.LOOKACRAWLER_GEO_MAX_HAR_MB = previous;
    }
  });

  test("files refused upstream are listed with the rest", async () => {
    const { deps } = fakeDeps();
    const refused = [{ file: "x.json", status: "error" as const, detail: "outside LOOKACRAWLER_GEO_DIR" }];
    const r = await analyze({ files: [CAPTURES], config: CONFIG, fetch: false, now: NOW, skipped: refused }, deps);
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect(r.skipped).toEqual(refused);
    const alone = await analyze({ files: [], config: CONFIG, fetch: false, now: NOW, skipped: refused }, fakeDeps().deps);
    expect(alone).toEqual({ ok: false, status: "error", reason: "x.json: outside LOOKACRAWLER_GEO_DIR" });
  });

  test("no captures, bad config", async () => {
    const { deps } = fakeDeps();
    expect(await analyze({ files: [], config: CONFIG, now: NOW }, deps)).toMatchObject({ ok: false, status: "error" });
    const config = tmpFile("bad-config.json", JSON.stringify({ brand: { name: "X", domains: ["x.example"] }, market: "Brazil" }));
    const r = await analyze({ files: [CAPTURES], config, now: NOW }, deps);
    expect(r).toMatchObject({ ok: false, status: "error" });
  });
});

describe("helpers", () => {
  test("needsFetch keeps lasting answers until max-age, retries transient ones", () => {
    const row = (status: string, fetchedAt = 0) => ({ url: "u", fetchedAt, status: status as never, page: null });
    expect(needsFetch(null, 0, DAY)).toBe(true);
    for (const s of ["ok", "robots", "not_html", "http_404"]) expect(needsFetch(row(s), DAY - 1, DAY)).toBe(false);
    for (const s of ["error", "blocked", "robots_unreachable", "http_429", "http_503"]) expect(needsFetch(row(s), 1, DAY)).toBe(true);
    expect(needsFetch(row("ok"), DAY, DAY)).toBe(true);
  });

  test("classifyFetchError reads the messages fetchDocument throws", () => {
    expect(classifyFetchError(new Error("HTTP 404: Not Found"))).toBe("http_404");
    expect(classifyFetchError(new Error("Anti-Bot protection triggered: HTTP Status 403"))).toBe("blocked");
    expect(classifyFetchError(new Error("Redirect to https://x/ is disallowed by robots.txt"))).toBe("robots");
    expect(classifyFetchError(new Error("Request timed out after 15000ms"))).toBe("error");
  });
});
