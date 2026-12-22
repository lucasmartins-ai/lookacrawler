/**
 * Sitemap reader for `seo audit`: urlset, plain-text sitemaps, and a
 * sitemapindex followed one level. `map` shares the parser and keeps its own
 * fetch loop: it stops at a URL budget and reports no per-file state.
 */
import { fetchDocument, type FetchedDocument } from "../extractor.js";
import { normalizeUrl } from "./page.js";

export type SitemapState = "read" | "index" | "nested_index" | "failed" | "not_sitemap" | "gzip" | "robots";

export interface SitemapFile {
  url: string;
  state: SitemapState;
  /** Page URLs read from a urlset, or child sitemaps listed by an index. */
  urls: number;
  reason?: string;
}

export interface SitemapRead {
  files: SitemapFile[];
  /** Page URLs, normalized and deduplicated, in sitemap order, with the first sitemap that lists each. */
  urls: Array<{ url: string; sitemap: string }>;
  /** True when a file or URL cap stopped the read. */
  truncated: boolean;
}

export interface SitemapOptions {
  maxFiles?: number;
  maxUrls?: number;
  timeoutMs?: number;
  proxy?: string;
  /**
   * robots.txt of the host serving a URL. Every sitemap file and every redirect hop is
   * checked against its own host's rules; disallowed files are listed as "robots".
   */
  robotsFor?: (url: string) => Promise<{ isAllowed(url: string): boolean }>;
  /** Test seam. */
  fetcher?: (url: string, options: Parameters<typeof fetchDocument>[1]) => Promise<FetchedDocument>;
}

const MAX_FILES = 50;
const MAX_URLS = 50_000;
/** Hosts one sitemap file may redirect across (example.com → www.example.com → a CDN). */
const MAX_HOSTS = 3;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** A numeric character reference, or the reference itself when it names no Unicode code point. */
const codePoint = (ref: string, n: number) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ref);

function decode(value: string): string {
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(value.trim());
  const raw = cdata ? cdata[1] : value;
  return raw
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name])
    .replace(/&#(\d+);/g, (ref, n: string) => codePoint(ref, Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (ref, n: string) => codePoint(ref, parseInt(n, 16)))
    .trim();
}

type SitemapKind = "urlset" | "index" | "unknown";

/** Locs of a sitemap body. */
export function parseSitemap(body: string, contentType: string): { kind: SitemapKind; locs: string[] } {
  const { kind, entries } = parseSitemapEntries(body, contentType);
  return { kind, locs: entries.map((e) => e.loc) };
}

/** Entries of a sitemap body. Unprefixed <loc> only, so image:loc and video:loc are not pages. */
export function parseSitemapEntries(body: string, contentType: string): { kind: SitemapKind; entries: Array<{ loc: string; lastmod?: string }> } {
  const head = body.slice(0, 2000);
  const kind = /<sitemapindex[\s>]/i.test(head) ? "index" : /<urlset[\s>]/i.test(head) ? "urlset" : null;
  if (kind) {
    // Two forward scans, not one lazy regex: thousands of unclosed <loc> tags would make that quadratic.
    const open = /<loc>/gi;
    const close = /<\/loc>/gi;
    const entries: Array<{ loc: string; lastmod?: string }> = [];
    while (open.exec(body)) {
      close.lastIndex = open.lastIndex;
      const end = close.exec(body);
      if (!end) break;
      const loc = decode(body.slice(open.lastIndex, end.index));
      // <lastmod> follows <loc> inside the same entry; the window is bounded so the scan stays linear.
      const rest = body.slice(close.lastIndex, close.lastIndex + 300).split(/<\/(?:url|sitemap)>/i, 1)[0];
      const lastmod = /<lastmod>\s*([^<\s]+)/i.exec(rest)?.[1];
      if (loc) entries.push(lastmod ? { loc, lastmod } : { loc });
      open.lastIndex = close.lastIndex;
    }
    return { kind, entries };
  }
  // sitemaps.org also allows a text file with one URL per line.
  if (contentType.toLowerCase().includes("text/plain")) {
    const locs = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l));
    if (locs.length > 0) return { kind: "urlset", entries: locs.map((loc) => ({ loc })) };
  }
  return { kind: "unknown", entries: [] };
}

/** Read sitemaps from these roots (robots.txt Sitemap: lines, or /sitemap.xml), one index level deep. */
export async function readSitemaps(roots: string[], options: SitemapOptions = {}): Promise<SitemapRead> {
  const maxFiles = options.maxFiles ?? MAX_FILES;
  const maxUrls = options.maxUrls ?? MAX_URLS;
  const fetcher = options.fetcher ?? fetchDocument;
  const files: SitemapFile[] = [];
  const urls: Array<{ url: string; sitemap: string }> = [];
  const seenUrls = new Set<string>();
  const seenFiles = new Set<string>();
  let truncated = false;

  // Depth 0: a root; depth 1: a child of a root index.
  const queue: Array<{ url: string; depth: number }> = [];
  for (const root of roots) {
    const url = normalizeUrl(root);
    if (url) queue.push({ url, depth: 0 });
  }

  while (queue.length > 0) {
    if (urls.length >= maxUrls || files.length >= maxFiles) {
      truncated = true;
      break;
    }
    const { url, depth } = queue.shift()!;
    if (seenFiles.has(url)) continue;
    seenFiles.add(url);
    if (/\.gz$/i.test(new URL(url).pathname)) {
      files.push({ url, state: "gzip", urls: 0 });
      continue;
    }
    const got = await fetchSitemap(url, fetcher, options);
    if ("state" in got) {
      files.push({ url, urls: 0, ...got });
      continue;
    }
    const doc = got.doc;
    const parsed = parseSitemap(doc.text, doc.contentType);
    if (parsed.kind === "unknown") {
      const gzip = /gzip/i.test(doc.contentType) || (doc.bytes[0] === 0x1f && doc.bytes[1] === 0x8b);
      files.push({ url, state: gzip ? "gzip" : "not_sitemap", urls: 0 });
      continue;
    }
    if (parsed.kind === "index") {
      if (depth > 0) {
        files.push({ url, state: "nested_index", urls: 0 });
        continue;
      }
      files.push({ url, state: "index", urls: parsed.locs.length });
      for (const loc of parsed.locs) {
        const child = normalizeUrl(loc, doc.url ?? url);
        if (child) queue.push({ url: child, depth: 1 });
      }
      continue;
    }
    let count = 0;
    for (const loc of parsed.locs) {
      const page = normalizeUrl(loc, doc.url ?? url);
      if (!page || seenUrls.has(page)) continue;
      if (urls.length >= maxUrls) {
        truncated = true;
        break;
      }
      seenUrls.add(page);
      urls.push({ url: page, sitemap: url });
      count++;
    }
    files.push({ url, state: "read", urls: count });
  }
  return { files, urls, truncated };
}

/**
 * Fetch one sitemap file. A redirect on the same host is checked against that
 * host's robots.txt; a redirect to another host starts over there, under that
 * host's robots.txt, at most MAX_HOSTS hosts in all.
 */
async function fetchSitemap(
  url: string,
  fetcher: NonNullable<SitemapOptions["fetcher"]>,
  options: SitemapOptions
): Promise<{ doc: FetchedDocument } | { state: "robots" | "failed"; reason?: string }> {
  let current = url;
  for (let hosts = 1; ; hosts++) {
    const robots = options.robotsFor ? await options.robotsFor(current) : undefined;
    if (robots && !robots.isAllowed(current)) {
      return current === url ? { state: "robots" } : { state: "robots", reason: `Redirect to ${current} is disallowed by robots.txt` };
    }
    const host = new URL(current).hostname;
    let offHost: string | null = null;
    try {
      const doc = await fetcher(current, {
        timeoutMs: options.timeoutMs ?? 15000,
        proxy: options.proxy,
        scanChallenge: false,
        allowRedirect: (next) => {
          if (new URL(next).hostname === host) return robots?.isAllowed(next) ?? true;
          offHost = next;
          return false;
        },
      });
      return { doc };
    } catch (err) {
      if (offHost !== null && hosts < MAX_HOSTS) {
        current = normalizeUrl(offHost) ?? offHost;
        continue;
      }
      const reason = offHost !== null ? `Redirects across more than ${MAX_HOSTS} hosts` : err instanceof Error ? err.message : String(err);
      return { state: /disallowed by robots\.txt/.test(reason) ? "robots" : "failed", reason };
    }
  }
}
