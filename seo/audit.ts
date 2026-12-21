/**
 * `seo audit`: resolve the start URL under robots.txt, read sitemaps, crawl one
 * host with a raw-HTML visitor, fetch canonical and hreflang targets the crawl
 * missed, then run the checks. Nothing is stored.
 */
import { compileUrlPatterns, crawlPages } from "../crawler.js";
import { failureEnvelope, type FailureStatus } from "../errors.js";
import { fetchDocument, type FetchedDocument } from "../extractor.js";
import { fetchRobotsTxt, isPathAllowed, loadRobots, normalizeRobotsPath, parseRobots, robotsFromText, type Robots } from "../robots.js";
import { runChecks, type AuditPage } from "./checks.js";
import { emptyPage, normalizeUrl, statusFromError, visitPage, type Hop } from "./page.js";
import { buildAuditReport, type AuditReport } from "./report.js";
import { readSitemaps } from "./sitemap.js";
import { validateTargetUrl } from "../security.js";

export const MAX_PAGES_DEFAULT = 100;
export const MAX_PAGES_CAP = 1000;
export const MAX_DEPTH_DEFAULT = 5;
const MAX_DEPTH_CAP = 20;
const VERIFY_CAP = 50;
const CONCURRENCY = 4;

export interface SeoAuditOptions {
  url: string;
  maxPages?: number;
  maxDepth?: number;
  include?: string[];
  exclude?: string[];
  /** Skip robots.txt on the audited site (for a site the operator owns). Other origins are still asked. */
  ignoreRobots?: boolean;
  limit?: number;
  timeoutMs?: number;
  proxy?: string;
  /** Test seam for the report's duration. */
  clock?: () => number;
}

export type SeoAuditOutcome =
  | { ok: true; data: AuditReport }
  | { ok: false; status: "robots" | "robots_unreachable" | FailureStatus; reason: string };

const clamp = (n: number | undefined, fallback: number, min: number, max: number) =>
  typeof n === "number" && Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;

const ALLOW_ALL = (state: Robots["state"]): Robots => ({ state, sitemaps: [], isAllowed: () => true });

interface Start {
  finalUrl: string;
  hops: Hop[];
  robots: Robots;
  /** robots.txt text of the final origin ("" when there is none or it was skipped). */
  robotsTxt: string;
  doc?: FetchedDocument;
}

/**
 * Follow the start URL under the robots.txt of every origin it passes through
 * (apex to www, http to https). A page that answered, even 404, is a start.
 */
async function resolveStart(url: string, options: SeoAuditOptions): Promise<Start | Extract<SeoAuditOutcome, { ok: false }>> {
  const hops: Hop[] = [];
  let current = normalizeUrl(url) ?? url;
  for (let origins = 0; origins < 4; origins++) {
    const origin = new URL(current).origin;
    let robots: Robots = ALLOW_ALL("ignored");
    let robotsTxt = "";
    if (!options.ignoreRobots) {
      const fetched = await fetchRobotsTxt(origin, { proxy: options.proxy });
      if (fetched.state === "unreachable") {
        return { ok: false, status: "robots_unreachable", reason: `${origin}/robots.txt did not answer, which means disallow everything (RFC 9309). Use --ignore-robots only on a site you own.` };
      }
      robots = fetched.state === "fetched" ? robotsFromText(origin, fetched.txt) : ALLOW_ALL("none");
      robotsTxt = fetched.txt;
    }
    if (!robots.isAllowed(current)) {
      return { ok: false, status: "robots", reason: `robots.txt disallows ${current} for lookacrawler. Use --ignore-robots only on a site you own.` };
    }
    let crossOrigin: string | null = null;
    try {
      const doc = await fetchDocument(current, {
        timeoutMs: options.timeoutMs ?? 15000,
        proxy: options.proxy,
        onRedirect: (hop) => hops.push({ url: normalizeUrl(hop.url) ?? hop.url, status: hop.status }),
        allowRedirect: (next) => {
          if (new URL(next).origin === origin) return robots.isAllowed(next);
          crossOrigin = next;
          return false;
        },
      });
      return { finalUrl: normalizeUrl(doc.url ?? current) ?? current, hops, robots, robotsTxt, doc };
    } catch (err) {
      if (crossOrigin !== null) {
        current = normalizeUrl(crossOrigin) ?? crossOrigin;
        continue;
      }
      const status = statusFromError(err, hops.length);
      // The site answered (404, 403, a robots veto on a same-origin hop): audit what is there.
      if (typeof status === "number" || status === "robots" || status === "redirect_limit") {
        const last = hops.length > 0 ? lastTarget(err, current) : current;
        return { finalUrl: last, hops, robots, robotsTxt };
      }
      return failureEnvelope(err);
    }
  }
  return { ok: false, status: "error", reason: "The start URL redirects across too many origins." };
}

function lastTarget(err: unknown, current: string): string {
  const veto = /^Redirect to (\S+) is disallowed/.exec(err instanceof Error ? err.message : "");
  return normalizeUrl(veto?.[1] ?? current) ?? current;
}

export async function runSeoAudit(options: SeoAuditOptions): Promise<SeoAuditOutcome> {
  try {
    // Bad patterns are input errors, found before any request.
    compileUrlPatterns(options.include ?? [], "include");
    compileUrlPatterns(options.exclude ?? [], "exclude");
  } catch (err) {
    return { ok: false, status: "invalid_input", reason: err instanceof Error ? err.message : String(err) };
  }
  try {
    return await audit(options);
  } catch (err) {
    return failureEnvelope(err);
  }
}

async function audit(options: SeoAuditOptions): Promise<SeoAuditOutcome> {
  const clock = options.clock ?? Date.now;
  const began = clock();
  const maxPages = clamp(options.maxPages, MAX_PAGES_DEFAULT, 1, MAX_PAGES_CAP);
  const maxDepth = clamp(options.maxDepth, MAX_DEPTH_DEFAULT, 0, MAX_DEPTH_CAP);
  const timeoutMs = options.timeoutMs ?? 15000;

  let start: Awaited<ReturnType<typeof resolveStart>>;
  try {
    await validateTargetUrl(options.url);
    start = await resolveStart(options.url, options);
  } catch (err) {
    return failureEnvelope(err);
  }
  if ("ok" in start) return start;
  const { finalUrl, hops, robots, robotsTxt } = start;
  const origin = new URL(finalUrl).origin;
  const host = new URL(finalUrl).hostname;

  // Sitemaps: robots.txt Sitemap: lines (read even with --ignore-robots), else /sitemap.xml.
  const listed = robotsTxt && !/^\s*</.test(robotsTxt) ? parseRobots(robotsTxt).sitemaps : [];
  const sitemaps = await readSitemaps(listed.length > 0 ? listed : [`${origin}/sitemap.xml`], {
    proxy: options.proxy,
    timeoutMs,
    isAllowed: options.ignoreRobots ? undefined : robots.isAllowed,
  });

  // The start page was fetched to resolve it; the crawl reuses that response once.
  let prefetched = start.doc;
  const fetcher = async (url: string, opts: Parameters<typeof fetchDocument>[1]) => {
    if (prefetched && normalizeUrl(url) === finalUrl) {
      const doc = prefetched;
      prefetched = undefined;
      return doc;
    }
    return fetchDocument(url, opts);
  };

  const crawl = await crawlPages<AuditPage>(
    {
      startUrl: finalUrl,
      maxDepth,
      maxPages,
      concurrency: CONCURRENCY,
      includePatterns: options.include,
      excludePatterns: options.exclude,
      ignoreRobots: options.ignoreRobots,
      robots,
      proxy: options.proxy,
      tail: sitemaps.urls.filter((u) => new URL(u.url).hostname === host).map((u) => u.url),
    },
    async (target) => {
      const page = await visitPage(target.url, { origin, timeoutMs, proxy: options.proxy, allowRedirect: target.allowRedirect, fetcher });
      return {
        page: { ...page, source: target.tail ? "sitemap" : "link" },
        links: page.status === 200 ? page.links : [],
        finalUrl: page.finalUrl,
      };
    },
    (target, err) => ({ ...emptyPage(target.url, target.url, statusFromError(err, 0), []), source: target.tail ? "sitemap" : "link" })
  );
  const pages = crawl.results;

  const verified = await verifyTargets(pages, { origin, robots, timeoutMs, proxy: options.proxy, ignoreRobots: options.ignoreRobots });

  const googlebot = robotsTxt && !/^\s*</.test(robotsTxt) ? parseRobots(robotsTxt, "googlebot").rules : [];
  const discovered = new Set<string>();
  for (const p of pages) {
    discovered.add(p.url);
    for (const l of p.links) discovered.add(l);
  }
  for (const u of sitemaps.urls) if (new URL(u.url).hostname === host) discovered.add(u.url);
  const googlebotBlocked = [...discovered].filter((u) => {
    const url = new URL(u);
    return url.hostname === host && !isPathAllowed(googlebot, normalizeRobotsPath(url.pathname + url.search));
  });

  const sections = runChecks({ origin, startUrl: finalUrl, pages, verified, sitemaps, googlebotBlocked, budgetHit: crawl.budgetHit });
  const report = buildAuditReport(
    {
      startUrl: normalizeUrl(options.url) ?? options.url,
      finalUrl,
      startRedirects: hops,
      linkPages: pages.filter((p) => p.source === "link").length,
      sitemapPages: pages.filter((p) => p.source === "sitemap").length,
      verified: verified.length,
      maxPages,
      maxDepth,
      budgetHit: crawl.budgetHit,
      robots: robots.state,
      sitemapsRead: sitemaps.files.filter((f) => f.state === "read").length,
      sitemapFiles: sitemaps.files.length,
      durationMs: clock() - began,
    },
    sections,
    options.limit
  );
  return { ok: true, data: report };
}

/** Fetch canonical and hreflang targets the crawl did not reach, each under its own origin's robots.txt. */
async function verifyTargets(
  pages: AuditPage[],
  options: { origin: string; robots: Robots; timeoutMs: number; proxy?: string; ignoreRobots?: boolean }
): Promise<AuditPage[]> {
  const known = new Set<string>();
  for (const p of pages) {
    known.add(p.url);
    known.add(p.finalUrl);
  }
  const targets: string[] = [];
  const want = (url: string) => {
    if (!known.has(url) && !targets.includes(url) && targets.length < VERIFY_CAP) targets.push(url);
  };
  for (const p of pages) {
    if (p.status !== 200 || !p.html) continue;
    const canon = [...new Set(p.canonicals)];
    if (canon.length === 1 && canon[0] !== p.finalUrl) want(canon[0]);
    for (const h of p.hreflang) if (h.href !== p.finalUrl) want(h.href);
  }

  const robotsByOrigin = new Map<string, Promise<Robots>>([[options.origin, Promise.resolve(options.robots)]]);
  const robotsFor = (origin: string) => {
    if (!robotsByOrigin.has(origin)) robotsByOrigin.set(origin, loadRobots(origin, { proxy: options.proxy }).catch(() => ALLOW_ALL("none")));
    return robotsByOrigin.get(origin)!;
  };

  const out: AuditPage[] = new Array(targets.length);
  let next = 0;
  const worker = async () => {
    while (next < targets.length) {
      const i = next++;
      const url = targets[i];
      const robots = await robotsFor(new URL(url).origin);
      if (!robots.isAllowed(url)) {
        out[i] = { ...emptyPage(url, url, "robots", []), source: "verify" };
        continue;
      }
      const page = await visitPage(url, { origin: options.origin, timeoutMs: options.timeoutMs, proxy: options.proxy, allowRedirect: robots.isAllowed });
      out[i] = { ...page, source: "verify" };
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  return out;
}
