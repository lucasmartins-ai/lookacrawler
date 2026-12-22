import {
  extractDeepPage,
  extractFastPage,
  fetchDocument,
  parseLightDocument,
  type ExtractedPage,
  type ImageMode,
  type LinkFormat,
} from "./extractor.js";
import { validateTargetUrl } from "./security.js";
import { loadRobots, type Robots, type RobotsState } from "./robots.js";
import { parseSitemapEntries } from "./seo/sitemap.js";

export interface DiscoveredUrl {
  url: string;
  source: "sitemap" | "robots" | "html_link";
  lastmod?: string;
}

export interface MapWebsiteOptions {
  url: string;
  maxLinks?: number;
  maxUrls?: number;
  includePatterns?: string[];
  excludePatterns?: string[];
  timeoutMs?: number;
  /** Skip robots.txt Disallow/Allow rules (default: respected). */
  ignoreRobots?: boolean;
}

export interface MapWebsiteResult {
  /** Host that was mapped: the one the start URL redirects to, when that is another host. */
  host: string;
  sitemapsFound: string[];
  totalDiscovered: number;
  urls: DiscoveredUrl[];
  /** "applied", "none" (no robots.txt), "unreachable" (5xx/timeout: nothing allowed) or "ignored". */
  robots: RobotsState;
  /** Discovered URLs left out because robots.txt disallows them. */
  skippedByRobots: string[];
}

export interface CrawlWebsiteOptions {
  startUrl?: string;
  url?: string;
  maxDepth?: number;
  maxPages?: number;
  concurrency?: number;
  includePatterns?: string[];
  excludePatterns?: string[];
  mode?: "fast" | "deep";
  linkFormat?: LinkFormat;
  imageMode?: ImageMode;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  proxy?: string;
  timeoutMs?: number;
  /** Skip robots.txt Disallow/Allow rules (default: respected). */
  ignoreRobots?: boolean;
}

export interface CrawledPage {
  url: string;
  depth: number;
  markdown: string;
  charCount: number;
  estimatedTokens: number;
  error?: string;
}

export interface CrawlWebsiteResult {
  startUrl: string;
  /** Set when `startUrl` redirects to another host: the crawl covered that host, without the caller's headers and cookies. */
  finalUrl?: string;
  totalPagesCrawled: number;
  totalEstimatedTokens: number;
  pages: CrawledPage[];
  robots: RobotsState;
  /** Links (and possibly the start URL) not fetched because robots.txt disallows them. */
  skippedByRobots: string[];
}

const MAX_URL_PATTERNS = 10;
const MAX_URL_PATTERN_LENGTH = 200;

/**
 * Compile include/exclude filters. Patterns are case-sensitive substrings where
 * `*` matches any run of characters; they are deliberately NOT regexes because
 * crawled URLs are attacker-controlled and a backtracking regex like
 * `^(([a-z/:.])+)+$` blocks the event loop for seconds (ReDoS).
 */
export function compileUrlPatterns(patterns: string[], kind: "include" | "exclude"): Array<(s: string) => boolean> {
  if (patterns.length > MAX_URL_PATTERNS) throw new Error(`Too many ${kind} patterns (max ${MAX_URL_PATTERNS})`);
  return patterns.map((p) => {
    if (p.length > MAX_URL_PATTERN_LENGTH) throw new Error(`${kind} pattern is too long (max ${MAX_URL_PATTERN_LENGTH} characters)`);
    // Fail loudly on old regex syntax: silently matching it literally would turn
    // an exclude like "logout|admin" into a no-op. ("?" and "+" stay legal: URLs use them.)
    if (/[\\^$()[\]{}|]|\.\*/.test(p)) {
      throw new Error(`Invalid ${kind} pattern "${p}": patterns are substrings where * is the only wildcard, not regexes`);
    }
    const parts = p.split("*").filter(Boolean);
    return (s: string) => {
      let at = 0;
      for (const part of parts) {
        const i = s.indexOf(part, at);
        if (i < 0) return false;
        at = i + part.length;
      }
      return true;
    };
  });
}

function makeUrlFilter(host: string, includePatterns: string[], excludePatterns: string[]): (candidate: string) => boolean {
  const include = compileUrlPatterns(includePatterns, "include");
  const exclude = compileUrlPatterns(excludePatterns, "exclude");
  return (candidate) => {
    try {
      const parsed = new URL(candidate);
      if (parsed.hostname !== host) return false;
      const hit = (m: (s: string) => boolean) => m(parsed.pathname) || m(candidate);
      if (exclude.some(hit)) return false;
      return include.length === 0 || include.some(hit);
    } catch {
      return false;
    }
  };
}

/** Same site with or without "www.": the only other host --ignore-robots still covers after a redirect. */
function isWwwTwin(a: string, b: string): boolean {
  const bare = (url: string) => new URL(url).hostname.replace(/^www\./, "");
  return bare(a) === bare(b);
}

// One page's links stay small in memory: a long <base href> is copied into every relative link.
const MAX_PAGE_LINKS = 10_000;
const MAX_LINK_LENGTH = 4_096;

/** Absolute http(s) links of a page, in document order, without fragments or repeats. */
function pageLinks(html: string, pageUrl: string): string[] {
  const document = parseLightDocument(html, pageUrl);
  const baseURI = document.baseURI; // honours <base href>; read once, the getter scans the document
  const base = baseURI.length > MAX_LINK_LENGTH ? undefined : baseURI;
  const links = new Set<string>();
  for (const a of Array.from(document.querySelectorAll("a[href]"))) {
    const resolved = URL.parse(a.getAttribute("href") ?? "", base);
    if (!resolved || !/^https?:$/.test(resolved.protocol)) continue;
    resolved.hash = "";
    if (resolved.href.length > MAX_LINK_LENGTH) continue;
    links.add(resolved.href);
    if (links.size >= MAX_PAGE_LINKS) break;
  }
  return Array.from(links);
}

/** Child sitemaps of an index that `map` reads, on top of its URL budget. */
const MAX_SITEMAP_FILES = 50;

/**
 * Discover the architecture and page inventory of a website via sitemaps, robots.txt, and link graphs.
 * A start URL that redirects to another host (example.com to www.example.com) maps that host.
 */
export async function mapWebsite(options: MapWebsiteOptions): Promise<MapWebsiteResult> {
  const { movedTo, ...first } = await mapHost(options);
  if (!movedTo) return first;
  const ignoreRobots = options.ignoreRobots && isWwwTwin(options.url, movedTo);
  const { movedTo: _again, ...second } = await mapHost({ ...options, url: movedTo, ignoreRobots });
  return second;
}

async function mapHost(options: MapWebsiteOptions): Promise<MapWebsiteResult & { movedTo?: string }> {
  const { url, timeoutMs = 10000, includePatterns = [], excludePatterns = [] } = options;
  const maxLimit = options.maxUrls ?? options.maxLinks ?? 100;
  await validateTargetUrl(url);

  const parsedStart = new URL(url);
  const origin = parsedStart.origin;
  const sitemapsFound: string[] = [];
  const discoveredMap = new Map<string, DiscoveredUrl>();

  const passesFilter = makeUrlFilter(parsedStart.hostname, includePatterns, excludePatterns);
  const skippedByRobots = new Set<string>();

  // 1. robots.txt: declared sitemaps and the Disallow/Allow rules, one fetch.
  //    Sitemaps are read even with --ignore-robots: they are a URL source.
  const robots = await loadRobots(origin);
  sitemapsFound.push(...robots.sitemaps);
  const obeyRobots = !options.ignoreRobots;
  const isUrlAllowed = (candidate: string): boolean => {
    if (!passesFilter(candidate)) return false;
    if (obeyRobots && !robots.isAllowed(candidate)) {
      if (skippedByRobots.size < maxLimit) skippedByRobots.add(candidate);
      return false;
    }
    return true;
  };
  const allowRedirect = obeyRobots ? robots.isAllowed : undefined;

  // Fallback to default sitemap.xml if none detected
  if (sitemapsFound.length === 0) {
    sitemapsFound.push(`${origin}/sitemap.xml`);
  }

  // 2. Fetch and parse sitemaps. An index (WordPress, Shopify and most CMSs
  //    publish one) lists more sitemaps, followed one level; they join the list.
  const roots = sitemapsFound.length;
  // The site declares its own sitemaps, wherever they are. An index can name any
  // host, so its children are read under the robots.txt of the host they are on.
  const otherHosts = new Map<string, Promise<Robots>>();
  const mayReadSitemap = async (sitemapUrl: string, isChild: boolean): Promise<boolean> => {
    if (!obeyRobots) return true;
    const { hostname, origin: sitemapOrigin } = new URL(sitemapUrl);
    if (!isChild || hostname === parsedStart.hostname) return robots.isAllowed(sitemapUrl);
    if (!otherHosts.has(sitemapOrigin)) otherHosts.set(sitemapOrigin, loadRobots(sitemapOrigin));
    return (await otherHosts.get(sitemapOrigin)!).isAllowed(sitemapUrl);
  };
  for (let i = 0; i < sitemapsFound.length && i < MAX_SITEMAP_FILES; i++) {
    const sitemapUrl = sitemapsFound[i];
    if (discoveredMap.size >= maxLimit) break;
    try {
      // Covers the /sitemap.xml fallback when robots.txt disallows it or was unreachable.
      if (!(await mayReadSitemap(sitemapUrl, i >= roots))) continue;
      await validateTargetUrl(sitemapUrl);
      const doc = await fetchDocument(sitemapUrl, { timeoutMs, allowRedirect });
      const { kind, entries } = parseSitemapEntries(doc.text, doc.contentType);
      for (const { loc, lastmod } of entries) {
        const found = URL.parse(loc, doc.url ?? sitemapUrl)?.href;
        if (!found) continue;
        if (kind === "index") {
          if (i >= roots || sitemapsFound.length >= MAX_SITEMAP_FILES) break;
          if (!sitemapsFound.includes(found)) sitemapsFound.push(found);
          continue;
        }
        if (discoveredMap.has(loc) || !isUrlAllowed(loc)) continue;
        discoveredMap.set(loc, { url: loc, source: "sitemap", lastmod });
        if (discoveredMap.size >= maxLimit) break;
      }
    } catch {
      /* sitemap fetch failed */
    }
  }

  // 3. If sitemaps yielded few links, parse links from root HTML page
  const homeAllowed = !obeyRobots || robots.isAllowed(url);
  if (!homeAllowed) skippedByRobots.add(url);
  let movedTo: string | undefined;
  if (discoveredMap.size < 10 && homeAllowed) {
    try {
      const home = await fetchDocument(url, { timeoutMs, allowRedirect });
      const homeUrl = home.url ?? url;
      if (new URL(homeUrl).hostname !== parsedStart.hostname) movedTo = homeUrl;
      for (const link of pageLinks(home.text, homeUrl)) {
        if (discoveredMap.size >= maxLimit) break;
        if (!discoveredMap.has(link) && isUrlAllowed(link)) discoveredMap.set(link, { url: link, source: "html_link" });
      }
    } catch (err) {
      // A redirect into a disallowed path is a robots skip, not a silent failure.
      const veto = /^Redirect to (\S+) is disallowed by robots\.txt/.exec(err instanceof Error ? err.message : "");
      if (veto) skippedByRobots.add(veto[1]);
    }
  }

  const urls = Array.from(discoveredMap.values()).slice(0, maxLimit);

  return {
    host: parsedStart.hostname,
    sitemapsFound,
    totalDiscovered: urls.length,
    urls,
    robots: obeyRobots ? robots.state : "ignored",
    skippedByRobots: Array.from(skippedByRobots),
    movedTo,
  };
}

/**
 * Pull every outbound href out of an already-extracted markdown document.
 *
 * Covers both link formats we emit: inline `[text](url)` and the footnote
 * reference block (`[1]: https://...`) produced by `link_format: references`.
 * `strip` yields neither, and menus are pruned before conversion: the crawler
 * adds the links of the page's HTML.
 */
export function extractHrefsFromMarkdown(markdown: string): string[] {
  const hrefs: string[] = [];
  const inline = /\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  let m: RegExpExecArray | null;
  while ((m = inline.exec(markdown)) !== null) {
    hrefs.push(m[1]);
  }
  const footnote = /^\[\d+\]:\s*(\S+)/gm;
  while ((m = footnote.exec(markdown)) !== null) {
    hrefs.push(m[1]);
  }
  return hrefs;
}

/** One page for a crawlPages visitor. Credentials are set only on the start origin. */
export interface CrawlTarget {
  url: string;
  depth: number;
  /** A tail URL (CrawlPagesOptions.tail): its links are not followed. */
  tail: boolean;
  /** Whether the engine will queue this page's links (depth and queue budget, read at call time). */
  wantLinks: () => boolean;
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  /** robots.txt veto for redirect hops (unset with ignoreRobots). */
  allowRedirect?: (url: string) => boolean;
}

export interface CrawlVisit<T> {
  page: T;
  /** Raw hrefs found on the page; the engine resolves, filters and queues them. */
  links: string[];
  /** URL after redirects, marked visited so a later link to it is not fetched again. */
  finalUrl?: string;
}

export interface CrawlPagesOptions {
  startUrl: string;
  maxDepth: number;
  maxPages: number;
  concurrency: number;
  includePatterns?: string[];
  excludePatterns?: string[];
  headers?: Record<string, string>;
  cookies?: Record<string, string>;
  proxy?: string;
  ignoreRobots?: boolean;
  /** Robots already loaded for the start origin; fetched here when absent. */
  robots?: Robots;
  /** URLs visited once the link crawl drains, while budget is left; their links are not followed. */
  tail?: string[];
}

export interface CrawlPagesResult<T> {
  results: T[];
  robots: RobotsState;
  skippedByRobots: string[];
  /** True when queued or tail URLs were left unvisited because maxPages was reached. */
  budgetHit: boolean;
}

/**
 * The crawl engine: queue, robots check, include/exclude filters, visited set
 * and worker pool. `visit` fetches one page and returns its record and links;
 * `fail` turns a thrown error into a record.
 */
export async function crawlPages<T>(
  options: CrawlPagesOptions,
  visit: (target: CrawlTarget) => Promise<CrawlVisit<T>>,
  fail: (target: CrawlTarget, error: unknown) => T
): Promise<CrawlPagesResult<T>> {
  const { startUrl, maxDepth, maxPages, concurrency, includePatterns = [], excludePatterns = [], ignoreRobots = false } = options;
  // Zero or NaN would start no worker and return an empty crawl as if it had worked.
  if (!(concurrency >= 1)) throw new Error("concurrency must be 1 or more");
  if (!(maxPages >= 1)) throw new Error("maxPages must be 1 or more");
  await validateTargetUrl(startUrl);
  const targetHost = new URL(startUrl).hostname;
  // Same host is enough to crawl a page, but credentials go only to the exact
  // start origin: never to http:// or another port of an https:// site.
  const startOrigin = new URL(startUrl).origin;

  const passesFilter = makeUrlFilter(targetHost, includePatterns, excludePatterns);
  const robots =
    options.robots ??
    (await loadRobots(startOrigin, { ignore: ignoreRobots, headers: options.headers, cookies: options.cookies, proxy: options.proxy }));
  // Fast mode checks each redirect hop too; deep mode's browser follows redirects on its own.
  const allowRedirect = ignoreRobots ? undefined : robots.isAllowed;
  const skippedByRobots = new Set<string>();
  const isUrlAllowed = (candidate: string): boolean => {
    if (!passesFilter(candidate)) return false;
    if (!robots.isAllowed(candidate)) {
      skippedByRobots.add(candidate);
      return false;
    }
    return true;
  };

  const queue: Array<{ url: string; depth: number }> = [];
  const visited = new Set<string>([startUrl]);
  const results: T[] = [];
  // The start URL is the caller's choice, so only robots (not the include/exclude filters) can veto it.
  if (robots.isAllowed(startUrl)) queue.push({ url: startUrl, depth: 0 });
  else skippedByRobots.add(startUrl);
  const tail = [...(options.tail ?? [])];
  // Tail pages are fetched but never expand the crawl.
  const TAIL_DEPTH = -1;

  const target = (url: string, depth: number): CrawlTarget => {
    const trusted = new URL(url).origin === startOrigin;
    return {
      url,
      depth,
      tail: depth === TAIL_DEPTH,
      // The visited page is not in results yet, hence the + 1.
      wantLinks: () => depth !== TAIL_DEPTH && depth < maxDepth && results.length + 1 + queue.length < maxPages * 2,
      headers: trusted ? options.headers : undefined,
      cookies: trusted ? options.cookies : undefined,
      allowRedirect,
    };
  };

  const crawlPage = async ({ url: currentUrl, depth }: { url: string; depth: number }): Promise<void> => {
    const item = target(currentUrl, depth);
    let visitResult: CrawlVisit<T>;
    try {
      visitResult = await visit(item);
    } catch (err) {
      results.push(fail(item, err));
      return;
    }
    results.push(visitResult.page);
    if (visitResult.finalUrl) visited.add(visitResult.finalUrl);
    if (depth === TAIL_DEPTH || depth >= maxDepth || results.length + queue.length >= maxPages * 2) return;
    for (const href of visitResult.links) {
      if (!href) continue;
      try {
        const resolved = new URL(href, currentUrl);
        resolved.hash = "";
        const normalizedUrl = resolved.toString();
        if (!visited.has(normalizedUrl) && isUrlAllowed(normalizedUrl)) {
          visited.add(normalizedUrl);
          queue.push({ url: normalizedUrl, depth: depth + 1 });
        }
      } catch {
        /* skip */
      }
    }
  };

  /** Next tail URL not yet visited and allowed, or undefined. */
  const nextTail = (): { url: string; depth: number } | undefined => {
    while (tail.length > 0) {
      let url: string;
      try {
        const resolved = new URL(tail.shift()!);
        resolved.hash = "";
        url = resolved.toString();
      } catch {
        continue;
      }
      if (visited.has(url) || !isUrlAllowed(url)) continue;
      visited.add(url);
      return { url, depth: TAIL_DEPTH };
    }
    return undefined;
  };

  // Worker pool: a slot is refilled as soon as its page finishes. Fixed-size
  // waves (`Promise.all` per batch) left every slot idle until the slowest page
  // of the batch returned. Tail URLs start only once the link crawl is drained.
  let inFlight = 0;
  // Link-crawl pages still running can queue more links, so the tail waits for them.
  let linkPagesInFlight = 0;
  await new Promise<void>((resolve) => {
    const pump = () => {
      while (inFlight < concurrency && results.length + inFlight < maxPages) {
        const item = queue.length > 0 ? queue.shift()! : linkPagesInFlight === 0 ? nextTail() : undefined;
        if (!item) break;
        const isLinkPage = item.depth !== TAIL_DEPTH;
        inFlight++;
        if (isLinkPage) linkPagesInFlight++;
        crawlPage(item).finally(() => {
          inFlight--;
          if (isLinkPage) linkPagesInFlight--;
          pump();
        });
      }
      if (inFlight === 0) resolve();
    };
    pump();
  });

  return {
    results,
    robots: robots.state,
    skippedByRobots: Array.from(skippedByRobots),
    budgetHit: queue.length > 0 || nextTail() !== undefined,
  };
}

/** Sign-out links: following one from a menu would end the caller's session mid-crawl. */
const SIGN_OUT_PATH = /(?:^|[/_.-])(?:log-?out|sign-?out|log-?off|sair)(?:$|[/_.-])/i;

/**
 * Links of an extracted page, content links first: they are the best use of the
 * page budget. The Markdown alone is not enough, because menus and footers are
 * pruned from it and `strip` removes every URL. Both come from the same
 * response (the rendered HTML in deep mode), so nothing is fetched twice.
 */
function crawlLinks(page: ExtractedPage): string[] {
  const content = extractHrefsFromMarkdown(page.markdown).flatMap((href) => URL.parse(href, page.finalUrl)?.href ?? []);
  if (!page.html) return content;
  const all = pageLinks(page.html, page.finalUrl).filter((link) => !SIGN_OUT_PATH.test(new URL(link).pathname));
  return [...content, ...all];
}

/**
 * Perform autonomous, recursive website crawling with depth boundaries, route filtering, and token accounting.
 */
export async function crawlWebsite(options: CrawlWebsiteOptions): Promise<CrawlWebsiteResult> {
  const startUrl = options.startUrl || options.url;
  if (!startUrl) {
    throw new Error("Missing startUrl for crawler");
  }
  const { maxDepth = 2, maxPages = 10, concurrency = 3, mode = "fast", linkFormat, imageMode, proxy, timeoutMs = 15000 } = options;

  // Set when the start page answered from another host.
  let moved: ExtractedPage | undefined;

  const crawlFrom = (from: string, access: Pick<CrawlPagesOptions, "headers" | "cookies" | "ignoreRobots">) =>
    crawlPages<CrawledPage>(
      {
        startUrl: from,
        maxDepth,
        maxPages,
        concurrency,
        includePatterns: options.includePatterns,
        excludePatterns: options.excludePatterns,
        proxy,
        ...access,
      },
      async ({ url, depth, headers, cookies, allowRedirect, wantLinks }) => {
        const shared = { url, timeoutMs, headers, cookies, proxy, linkFormat, imageMode };
        const extracted =
          moved?.finalUrl === url
            ? moved
            : mode === "deep"
              ? await extractDeepPage(shared)
              : await extractFastPage({ ...shared, allowRedirect });
        const { markdown, finalUrl } = extracted;
        const charCount = markdown.length;
        const page: CrawledPage = { url, depth, markdown, charCount, estimatedTokens: Math.ceil(charCount / 4) };
        if (depth === 0 && !moved && new URL(finalUrl).hostname !== new URL(url).hostname) {
          moved = extracted;
          return { page, links: [] };
        }
        let links: string[] = [];
        try {
          if (wantLinks()) links = crawlLinks(extracted);
        } catch {
          /* link discovery error ignored */
        }
        return { page, links, finalUrl };
      },
      ({ url, depth }, err: any) => ({
        url,
        depth,
        markdown: "",
        charCount: 0,
        estimatedTokens: 0,
        error: err?.message || String(err),
      })
    );

  let crawl = await crawlFrom(startUrl, { headers: options.headers, cookies: options.cookies, ignoreRobots: options.ignoreRobots });
  if (moved) {
    // example.com answers from www.example.com: none of its links are on the
    // requested host, so the crawl would end at one page. Start again on the
    // host that answered, under its own robots.txt. The caller's headers and
    // cookies were meant for the requested host and stay behind.
    const ignoreRobots = options.ignoreRobots && isWwwTwin(startUrl, moved.finalUrl);
    crawl = await crawlFrom(moved.finalUrl, { ignoreRobots });
  }

  return {
    startUrl,
    ...(moved ? { finalUrl: moved.finalUrl } : {}),
    totalPagesCrawled: crawl.results.length,
    totalEstimatedTokens: crawl.results.reduce((sum, p) => sum + p.estimatedTokens, 0),
    pages: crawl.results,
    robots: crawl.robots,
    skippedByRobots: crawl.skippedByRobots,
  };
}
