import { classifyFailure } from "./errors.js";
import { recordMetric } from "./metrics.js";

/**
 * Resilience, Proxying, and Anti-Bot Module for LookaCrawler
 */

export interface AntiBotCheckResult {
  isBlocked: boolean;
  reason?: string;
  isRetryable?: boolean;
}

/**
 * High-confidence challenge markers that indicate an active anti-bot interstitial.
 */
const CHALLENGE_SIGNATURES = [
  "just a moment...",
  "attention required!",
  "checking your browser before accessing",
  "verify you are human",
  "cf-browser-verification",
  "cloudflarecaptcha",
  "ddos-guard",
  "<form id=\"challenge-form\"",
  "<form id='challenge-form'",
  // DataDome / PerimeterX / Akamai interstitial copy. These pages render no
  // captcha widget, so the DOM-marker check below misses them entirely.
  "enable javascript and cookies to continue",
];

/**
 * CAPTCHA widgets. A challenge page has one, and so does an ordinary contact
 * form, so these count as a block only when the page has almost no text of its
 * own (see CHALLENGE_MAX_TEXT).
 */
const CAPTCHA_DOM_MARKERS = [
  "cf-turnstile",
  "challenges.cloudflare.com",
  "class=\"g-recaptcha\"",
  "class='g-recaptcha'",
  "class=\"h-captcha\"",
  "class='h-captcha'",
];

/** Visible characters (spaces excluded) from which a page has content of its own: about 50 words. */
const CHALLENGE_MAX_TEXT = 300;

/** Elements whose text the reader never sees. */
const HIDDEN_TEXT_TAGS = ["script", "style", "noscript", "template", "title"];

/**
 * Whether `lowerHtml` shows at least `min` non-space characters. One forward
 * scan that stops at `min`: the input is whatever the site sent, so no regex
 * that can backtrack.
 */
function hasVisibleText(lowerHtml: string, min: number): boolean {
  let seen = 0;
  let i = 0;
  while (i < lowerHtml.length) {
    const lt = lowerHtml.indexOf("<", i);
    const end = lt === -1 ? lowerHtml.length : lt;
    for (; i < end; i++) {
      if (lowerHtml.charCodeAt(i) > 32 && ++seen >= min) return true;
    }
    if (lt === -1) return false;
    let next: number;
    if (lowerHtml.startsWith("<!--", lt)) {
      next = lowerHtml.indexOf("-->", lt + 4);
    } else {
      const hidden = HIDDEN_TEXT_TAGS.find(
        (tag) => lowerHtml.startsWith(tag, lt + 1) && !/[a-z0-9-]/.test(lowerHtml.charAt(lt + 1 + tag.length))
      );
      const from = hidden ? lowerHtml.indexOf(`</${hidden}`, lt) : lt;
      next = from === -1 ? -1 : lowerHtml.indexOf(">", from);
    }
    if (next === -1) return false; // unclosed: nothing after it is visible
    i = lowerHtml.startsWith("-->", next) ? next + 3 : next + 1;
  }
  return false;
}

/**
 * Cloudflare's challenge pages carry "cf-chl-*" ids. A rendered Turnstile
 * widget adds "cf-chl-widget-*", which says nothing about the page around it.
 */
function hasChallengeId(lowerHtml: string): boolean {
  for (let at = lowerHtml.indexOf("cf-chl-"); at !== -1; at = lowerHtml.indexOf("cf-chl-", at + 7)) {
    if (!lowerHtml.startsWith("widget", at + 7)) return true;
  }
  return false;
}

/**
 * Inspect HTTP status code and HTML body for anti-bot or CAPTCHA blocks.
 */
export function detectAntiBot(status: number, htmlContent: string): AntiBotCheckResult {
  if (status === 403) {
    return {
      isBlocked: true,
      reason: `HTTP Status 403 (Forbidden / Bot Blocked)`,
      isRetryable: false,
    };
  }

  if (status === 429) {
    return {
      isBlocked: true,
      reason: `HTTP Status 429 (Rate Limited)`,
      isRetryable: true,
    };
  }

  if (status === 503) {
    return {
      isBlocked: true,
      reason: `HTTP Status 503 (Service Unavailable)`,
      isRetryable: true,
    };
  }

  const lowerHtml = htmlContent.toLowerCase();

  // Check high confidence challenge signatures
  for (const sig of CHALLENGE_SIGNATURES) {
    if (lowerHtml.includes(sig)) {
      return {
        isBlocked: true,
        reason: `Anti-bot / CAPTCHA signature detected: "${sig}"`,
        isRetryable: false,
      };
    }
  }

  if (hasChallengeId(lowerHtml)) {
    return { isBlocked: true, reason: `Anti-bot / CAPTCHA signature detected: "cf-chl-"`, isRetryable: false };
  }

  // A captcha widget is a block only when there is no page around it.
  const widget = CAPTCHA_DOM_MARKERS.find((marker) => lowerHtml.includes(marker));
  if (widget && !hasVisibleText(lowerHtml, CHALLENGE_MAX_TEXT)) {
    return {
      isBlocked: true,
      reason: `Interactive CAPTCHA widget detected: "${widget}"`,
      isRetryable: false,
    };
  }

  // Check page title for standalone block messages
  const titleMatch = htmlContent.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const pageTitle = titleMatch[1].trim().toLowerCase();
    if (
      pageTitle === "access denied" ||
      pageTitle === "robot check" ||
      pageTitle === "security check" ||
      pageTitle === "blocked" ||
      pageTitle.startsWith("just a moment")
    ) {
      return {
        isBlocked: true,
        reason: `Anti-bot challenge title detected: "${titleMatch[1].trim()}"`,
        isRetryable: false,
      };
    }
  }

  return { isBlocked: false };
}

/**
 * Simple in-memory Per-Domain Rate Limiter
 */
export class RateLimiter {
  private lastRequestMap = new Map<string, number>();
  private domainQueues = new Map<string, Promise<void>>();
  private defaultDelayMs: number;

  constructor(defaultDelayMs = 500) {
    this.defaultDelayMs = defaultDelayMs;
  }

  /**
   * Extract hostname domain from URL
   */
  private getDomain(url: string): string {
    try {
      const parsed = new URL(url);
      return parsed.hostname;
    } catch {
      return "default";
    }
  }

  /**
   * Enforce rate limit delay before executing request for a domain
   */
  async throttle(url: string, delayMs = this.defaultDelayMs): Promise<void> {
    const domain = this.getDomain(url);
    const previous = this.domainQueues.get(domain) || Promise.resolve();
    const scheduled = previous.then(async () => {
      const elapsed = Date.now() - (this.lastRequestMap.get(domain) || 0);
      if (elapsed < delayMs) {
        await new Promise((resolve) => setTimeout(resolve, delayMs - elapsed));
      }
      this.lastRequestMap.set(domain, Date.now());
    });
    this.domainQueues.set(domain, scheduled.catch(() => {}));
    await scheduled;
  }
}

export const globalRateLimiter = new RateLimiter(300);

/**
 * Proxy Manager for handling proxy URL selection and rotation
 */
export class ProxyManager {
  private proxies: string[];
  private currentIndex = 0;

  constructor(proxies: string[] = []) {
    this.proxies = proxies.filter((p) => p.trim().length > 0);
  }

  /**
   * Get current or next rotated proxy URL
   */
  getProxy(specificProxy?: string): string | undefined {
    if (specificProxy && specificProxy.trim().length > 0) {
      return specificProxy;
    }
    if (this.proxies.length === 0) {
      return undefined;
    }
    const proxy = this.proxies[this.currentIndex % this.proxies.length];
    this.currentIndex++;
    return proxy;
  }

  addProxy(proxyUrl: string): void {
    if (!this.proxies.includes(proxyUrl)) {
      this.proxies.push(proxyUrl);
    }
  }

  get size(): number {
    return this.proxies.length;
  }
}

/**
 * Process-wide proxy pool, fed once from `LOOKACRAWLER_PROXIES`.
 *
 * The pool previously existed as a tested-but-never-instantiated class, so
 * `--proxy` took exactly one URL per run and an IP block could not be routed
 * around. One shared instance now sits on both the fetch and the browser path,
 * so every request without an explicit `--proxy` pulls the next entry.
 *
 * Format: comma or whitespace separated URLs, e.g.
 *   LOOKACRAWLER_PROXIES="http://p1:8080,socks5://p2:1080"
 *
 * ponytail: round-robin only, no health scoring or per-domain stickiness.
 * Add sticky sessions when a target actually needs session affinity.
 */
export const proxyPool = new ProxyManager(
  (process.env.LOOKACRAWLER_PROXIES || "")
    .split(/[\s,]+/)
    .map((p) => p.trim())
    .filter(Boolean)
);

export interface RetryOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  backoffFactor?: number;
}

/** Longest server-requested wait we sit through. Beyond it, failing now is more useful. */
const MAX_RETRY_AFTER_MS = 15_000;

/** `Retry-After` (seconds or an HTTP date) in milliseconds; undefined when absent or unreadable. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/**
 * Retry an asynchronous function with exponential backoff. An error carrying
 * `retryAfterMs` (the server's Retry-After) waits at least that long.
 */
export async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  optionsOrMaxRetries: RetryOptions | number = {},
  initialDelayMsParam?: number,
  backoffFactorParam?: number
): Promise<T> {
  const options: RetryOptions =
    typeof optionsOrMaxRetries === "number"
      ? {
          maxRetries: optionsOrMaxRetries,
          initialDelayMs: initialDelayMsParam,
          backoffFactor: backoffFactorParam,
        }
      : optionsOrMaxRetries;

  const maxRetries = options.maxRetries ?? 3;
  const initialDelayMs = options.initialDelayMs ?? 500;
  const backoffFactor = options.backoffFactor ?? 2;

  let attempt = 0;
  let delay = initialDelayMs;

  while (true) {
    try {
      attempt++;
      return await fn();
    } catch (error: any) {
      if (attempt > maxRetries) {
        throw error;
      }
      const message = error instanceof Error ? error.message : String(error);
      // The status code only counts where a status sits: a bare "429" also matched URLs in the
      // message (a robots veto on port 44290 was retried 3 times, CI 21/11/2026).
      const isRetryableStatus = /(?:^|HTTP(?: Status)? )(?:429|503)\b/.test(message) ||
        message.includes("Rate Limited") || message.includes("Service Unavailable");

      if (!isRetryableStatus) {
        if (/HTTP (?:400|401|403|404|405|406|410|413|422)/.test(message) ||
            message.includes("Anti-Bot protection") || message.includes("Only HTTP/HTTPS") ||
            message.includes("private or local hosts") || message.includes("selector") ||
            // Same bytes, same parse result: retrying only repeats the expensive work.
            message.includes("PDF could not be parsed") ||
            // A robots.txt veto does not change between attempts.
            message.includes("disallowed by robots.txt") ||
            // Nor does a hostname without a DNS record, or a malformed request.
            ["dead_domain", "invalid_input"].includes(classifyFailure(message))) {
          throw error;
        }
      }

      const retryAfterMs = Number(error?.retryAfterMs) || 0;
      if (retryAfterMs > MAX_RETRY_AFTER_MS) throw error;

      recordMetric("retries");
      await new Promise((resolve) => setTimeout(resolve, Math.max(delay, retryAfterMs)));
      delay *= backoffFactor;
    }
  }
}
