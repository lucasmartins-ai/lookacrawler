/**
 * Sitemap reader for `seo audit`: urlset, plain-text sitemaps, and a
 * sitemapindex followed one level. `map` keeps its own reader.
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
  /** robots.txt check for sitemap files (skipped files are listed as "robots"). */
  isAllowed?: (url: string) => boolean;
  /** Test seam. */
  fetcher?: (url: string, options: Parameters<typeof fetchDocument>[1]) => Promise<FetchedDocument>;
}

const MAX_FILES = 50;
const MAX_URLS = 50_000;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(value: string): string {
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(value.trim());
  const raw = cdata ? cdata[1] : value;
  return raw
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => ENTITIES[name])
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .trim();
}

/** Locs of a sitemap body. Unprefixed <loc> only, so image:loc and video:loc are not pages. */
export function parseSitemap(body: string, contentType: string): { kind: "urlset" | "index" | "unknown"; locs: string[] } {
  const head = body.slice(0, 2000);
  const kind = /<sitemapindex[\s>]/i.test(head) ? "index" : /<urlset[\s>]/i.test(head) ? "urlset" : null;
  if (kind) {
    const locs: string[] = [];
    for (const m of body.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)) {
      const loc = decode(m[1]);
      if (loc) locs.push(loc);
    }
    return { kind, locs };
  }
  // sitemaps.org also allows a text file with one URL per line.
  if (contentType.toLowerCase().includes("text/plain")) {
    const locs = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^https?:\/\//i.test(l));
    if (locs.length > 0) return { kind: "urlset", locs };
  }
  return { kind: "unknown", locs: [] };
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
    if (options.isAllowed && !options.isAllowed(url)) {
      files.push({ url, state: "robots", urls: 0 });
      continue;
    }
    let doc: FetchedDocument;
    try {
      doc = await fetcher(url, { timeoutMs: options.timeoutMs ?? 15000, proxy: options.proxy, scanChallenge: false });
    } catch (err) {
      files.push({ url, state: "failed", urls: 0, reason: err instanceof Error ? err.message : String(err) });
      continue;
    }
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
        const child = normalizeUrl(loc, url);
        if (child) queue.push({ url: child, depth: 1 });
      }
      continue;
    }
    let count = 0;
    for (const loc of parsed.locs) {
      const page = normalizeUrl(loc, url);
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
