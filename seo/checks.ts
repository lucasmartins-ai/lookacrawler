/**
 * SEO checks: pure functions over the page records of one run. URLs stay full
 * here; the report shortens them. Nothing in this file fetches.
 */
import { DESCRIPTION_CAP, inRange, SEO_LIMITS, type Hop, type PageStatus, type SeoPage } from "./page.js";
import type { SitemapRead } from "./sitemap.js";

export interface AuditPage extends SeoPage {
  /** "link": reached by following links; "sitemap": listed in a sitemap only; "verify": a canonical or hreflang target. */
  source: "link" | "sitemap" | "verify";
}

export interface CheckInput {
  origin: string;
  startUrl: string;
  /** Crawled pages (link crawl, then sitemap-only), in fetch order. */
  pages: AuditPage[];
  /** Canonical and hreflang targets fetched off the crawl. */
  verified: AuditPage[];
  sitemaps: SitemapRead;
  /** Discovered URLs the googlebot group of robots.txt disallows. */
  googlebotBlocked: string[];
  budgetHit: boolean;
}

export interface Table {
  title?: string;
  columns: string[];
  rows: string[][];
}

export interface Section {
  key: string;
  title: string;
  /** Pages or URLs that fail this check. */
  failing: number;
  /** One line for the summary. */
  summary: string;
  notes: string[];
  tables: Table[];
}

export const NOT_CHECKED = "not checked";

const HREFLANG_CODE = /^(?:x-default|[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?)$/i;

const fold = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
const statusText = (s: PageStatus) => (s === "offsite" ? "other host, not followed" : String(s));
/** Report cells keep long titles and descriptions to one readable line. */
const clip = (s: string, n = 100) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Verb agreeing with a count: verb(1, "points", "point") is "points". */
const verb = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function runChecks(input: CheckInput): Section[] {
  const ctx = context(input);
  return [
    statusCodes(ctx),
    redirects(ctx),
    titles(ctx),
    descriptions(ctx),
    headings(ctx),
    canonicals(ctx),
    indexability(ctx),
    hreflang(ctx),
    internalLinks(ctx),
    orphans(ctx),
    coverage(ctx),
    structuredData(ctx),
  ];
}

interface Context extends CheckInput {
  host: string;
  /** Any fetched record (crawled or verified) by requested URL, else by final URL of a 200. */
  lookup: (url: string) => AuditPage | undefined;
  /** Crawled 200 HTML pages, one per final URL. */
  content: AuditPage[];
  indexable: AuditPage[];
  /** Source final URLs linking to a URL (by link target and by where it redirects). */
  inbound: Map<string, string[]>;
  inSitemap: Set<string>;
  sitemapRead: boolean;
}

const isIndexable = (p: AuditPage) => !p.noindex && p.canonicals.every((c) => c === p.finalUrl);

function context(input: CheckInput): Context {
  const byUrl = new Map<string, AuditPage>();
  const byFinal = new Map<string, AuditPage>();
  for (const p of [...input.pages, ...input.verified]) {
    if (!byUrl.has(p.url)) byUrl.set(p.url, p);
    if (p.status === 200 && !byFinal.has(p.finalUrl)) byFinal.set(p.finalUrl, p);
  }
  const lookup = (url: string) => byUrl.get(url) ?? byFinal.get(url);

  const seenFinal = new Set<string>();
  const content: AuditPage[] = [];
  const host = new URL(input.origin).hostname;
  for (const p of input.pages) {
    // The audit reads one host: a page from any other host is not the site's.
    if (p.status !== 200 || !p.html || seenFinal.has(p.finalUrl) || new URL(p.finalUrl).hostname !== host) continue;
    seenFinal.add(p.finalUrl);
    content.push(p);
  }

  const inbound = new Map<string, string[]>();
  const add = (target: string, source: string) => {
    const list = inbound.get(target) ?? [];
    if (!list.includes(source)) list.push(source);
    inbound.set(target, list);
  };
  for (const p of content) {
    for (const link of p.links) {
      const final = lookup(link)?.finalUrl;
      if (link !== p.finalUrl) add(link, p.finalUrl);
      if (final && final !== link && final !== p.finalUrl) add(final, p.finalUrl);
    }
  }

  return {
    ...input,
    host,
    lookup,
    content,
    indexable: content.filter(isIndexable),
    inbound,
    inSitemap: new Set(input.sitemaps.urls.map((u) => u.url)),
    sitemapRead: input.sitemaps.files.some((f) => f.state === "read"),
  };
}

const inboundCount = (ctx: Context, url: string) => ctx.inbound.get(url)?.length ?? 0;

/** Where a crawled page was found, for "linked from" columns. */
function foundVia(ctx: Context, p: AuditPage): string {
  const from = ctx.inbound.get(p.url)?.[0];
  if (from) return from;
  if (p.url === ctx.startUrl) return "start URL";
  return p.source === "sitemap" ? "sitemap" : "";
}

/** A target's state as a canonical or hreflang target: "ok", or what is wrong with it. */
function targetProblem(ctx: Context, url: string): string {
  const t = ctx.lookup(url);
  if (!t) return NOT_CHECKED;
  if (t.status !== 200) return `status ${statusText(t.status)}`;
  if (t.redirects.length > 0 && t.url === url) return "redirects";
  if (t.noindex) return "noindex";
  if (t.html && !t.canonicals.every((c) => c === t.finalUrl)) return "canonicalised elsewhere";
  return "ok";
}

function statusCodes(ctx: Context): Section {
  const counts = new Map<string, number>();
  for (const p of ctx.pages) counts.set(statusText(p.status), (counts.get(statusText(p.status)) ?? 0) + 1);
  // A redirect off the host answered (3xx); the Redirects section lists it.
  const failing = ctx.pages.filter((p) => p.status !== 200 && p.status !== "offsite");
  const offsite = ctx.pages.length - failing.length - ctx.pages.filter((p) => p.status === 200).length;
  return {
    key: "status",
    title: "Status codes",
    failing: failing.length,
    summary: `${plural(failing.length, "page")} of ${ctx.pages.length} did not return 200${offsite > 0 ? ` (${offsite} more redirected to another host, not followed)` : ""}`,
    notes: [],
    tables: [
      { columns: ["Status", "Pages"], rows: [...counts].sort((a, b) => b[1] - a[1]).map(([s, n]) => [s, `${n}`]) },
      {
        title: "Pages that did not return 200",
        columns: ["URL", "Status", "Linked from"],
        rows: failing.map((p) => [p.url, statusText(p.status), foundVia(ctx, p)]),
      },
    ],
  };
}

function redirects(ctx: Context): Section {
  const chains = ctx.pages.filter((p) => p.redirects.length > 0);
  const long = chains.filter((p) => p.redirects.length >= 2).length;
  const limit = chains.filter((p) => p.status === "redirect_limit").length;
  const linksToRedirects = chains.reduce((n, p) => n + inboundCount(ctx, p.url), 0);
  const rows = chains
    .map((p) => ({ p, links: inboundCount(ctx, p.url) }))
    .sort((a, b) => b.p.redirects.length - a.p.redirects.length || b.links - a.links)
    .map(({ p, links }) => [p.url, hopsText(p.redirects), p.finalUrl, statusText(p.status), `${links}`]);
  return {
    key: "redirects",
    title: "Redirects",
    failing: chains.length,
    summary: `${plural(chains.length, "URL")} ${verb(chains.length, "redirects", "redirect")} (${long} with 2 or more hops, ${limit} hit the redirect limit); ${plural(linksToRedirects, "internal link")} ${verb(linksToRedirects, "points", "point")} at a redirect`,
    notes: [],
    tables: [{ columns: ["From", "Hops", "To", "Final status", "Internal links to it"], rows }],
  };
}

const hopsText = (hops: Hop[]) => hops.map((h) => h.status).join(" → ");

function textCheck(ctx: Context, key: "title" | "description", title: string, label: string): Section {
  const [min, max] = SEO_LIMITS[key];
  const problems: string[][] = [];
  const failingPages = new Set<string>();
  const groups = new Map<string, AuditPage[]>();
  for (const p of ctx.indexable) {
    const value = p[key];
    if (!value) {
      problems.push([p.finalUrl, "missing", ""]);
      failingPages.add(p.finalUrl);
      continue;
    }
    if (!inRange(value.length, SEO_LIMITS[key])) {
      const length = key === "description" && value.length >= DESCRIPTION_CAP ? `${DESCRIPTION_CAP}+` : `${value.length}`;
      problems.push([p.finalUrl, `length ${length} (aim for ${min}-${max})`, clip(value)]);
      failingPages.add(p.finalUrl);
    }
    const k = fold(value);
    groups.set(k, [...(groups.get(k) ?? []), p]);
  }
  const duplicates = [...groups.values()].filter((g) => g.length > 1).sort((a, b) => b.length - a.length);
  for (const g of duplicates) for (const p of g) failingPages.add(p.finalUrl);
  const missing = problems.filter((r) => r[1] === "missing").length;
  return {
    key,
    title,
    failing: failingPages.size,
    summary: `${missing} missing, ${problems.length - missing} outside ${min}-${max} characters, ${plural(duplicates.length, "duplicate group")} (${ctx.indexable.length} indexable pages)`,
    notes: [],
    tables: [
      { title: "Missing or off-length", columns: ["URL", "Issue", label], rows: problems },
      {
        title: "Duplicates",
        columns: [label, "Pages", "Example", "Example"],
        rows: duplicates.map((g) => [clip(g[0][key]!), `${g.length}`, g[0].finalUrl, g[1].finalUrl]),
      },
    ],
  };
}

const titles = (ctx: Context) => textCheck(ctx, "title", "Titles", "Title");
const descriptions = (ctx: Context) => textCheck(ctx, "description", "Meta descriptions", "Description");

function headings(ctx: Context): Section {
  const bad = ctx.indexable.filter((p) => p.h1 !== 1);
  const missing = bad.filter((p) => p.h1 === 0).length;
  return {
    key: "h1",
    title: "H1",
    failing: bad.length,
    summary: `${missing} without an H1, ${bad.length - missing} with more than one`,
    notes: [],
    tables: [{ columns: ["URL", "H1 count"], rows: bad.map((p) => [p.finalUrl, `${p.h1}`]) }],
  };
}

function canonicals(ctx: Context): Section {
  const rows: string[][] = [];
  let missing = 0;
  let conflicting = 0;
  let elsewhere = 0;
  let badTarget = 0;
  for (const p of ctx.content) {
    const unique = [...new Set(p.canonicals)];
    if (unique.length === 0) {
      if (p.noindex) continue;
      missing++;
      rows.push([p.finalUrl, "missing", "", ""]);
      continue;
    }
    if (unique.length > 1) {
      conflicting++;
      rows.push([p.finalUrl, `${unique.length} canonicals disagree`, unique[0], ""]);
      continue;
    }
    const target = unique[0];
    if (target === p.finalUrl) continue;
    elsewhere++;
    const otherHost = new URL(target).hostname !== ctx.host;
    const state = targetProblem(ctx, target);
    const bad = otherHost || (state !== "ok" && state !== NOT_CHECKED);
    if (bad) badTarget++;
    rows.push([p.finalUrl, otherHost ? "points to another host" : "points elsewhere", target, state]);
  }
  return {
    key: "canonical",
    title: "Canonicals",
    failing: missing + conflicting + badTarget,
    summary: `${missing} missing, ${conflicting} conflicting, ${elsewhere} ${verb(elsewhere, "points", "point")} elsewhere (${badTarget} to a bad target or another host)`,
    notes: [],
    tables: [{ columns: ["URL", "Issue", "Canonical", "Target"], rows }],
  };
}

function indexability(ctx: Context): Section {
  const noindex = ctx.pages.filter((p) => p.status === 200 && p.noindex);
  const inSitemap = noindex.filter((p) => ctx.inSitemap.has(p.url) || ctx.inSitemap.has(p.finalUrl));
  return {
    key: "indexability",
    title: "Indexability",
    failing: inSitemap.length + ctx.googlebotBlocked.length,
    summary: `${plural(noindex.length, "noindex page")} (${inSitemap.length} listed in a sitemap); ${plural(ctx.googlebotBlocked.length, "URL")} Googlebot may not fetch`,
    notes: [],
    tables: [
      { title: "noindex pages", columns: ["URL", "In a sitemap"], rows: noindex.map((p) => [p.finalUrl, inSitemap.includes(p) ? "yes" : "no"]) },
      { title: "Disallowed for Googlebot by robots.txt", columns: ["URL"], rows: ctx.googlebotBlocked.map((u) => [u]) },
    ],
  };
}

function hreflang(ctx: Context): Section {
  const withTags = ctx.content.filter((p) => p.hreflang.length > 0);
  const codes = new Map<string, Set<string>>();
  const rows: string[][] = [];
  const failing = new Set<string>();
  let notChecked = 0;
  let xDefault = 0;
  const issue = (p: AuditPage, text: string, code: string, target: string) => {
    rows.push([p.finalUrl, text, code, target]);
    failing.add(p.finalUrl);
  };
  for (const p of withTags) {
    const byCode = new Map<string, Set<string>>();
    for (const { code, href } of p.hreflang) {
      const lower = code.toLowerCase();
      if (!codes.has(lower)) codes.set(lower, new Set());
      codes.get(lower)!.add(p.finalUrl);
      byCode.set(lower, (byCode.get(lower) ?? new Set()).add(href));
      if (!HREFLANG_CODE.test(code)) issue(p, "invalid code", code, href);
      else if (/-uk$/i.test(code)) issue(p, "UK is not a region code (use GB)", code, href);
    }
    if (byCode.has("x-default")) xDefault++;
    if (!p.hreflang.some((h) => h.href === p.finalUrl)) issue(p, "no self-reference", "", "");
    for (const [code, hrefs] of byCode) if (hrefs.size > 1) issue(p, "code points at several URLs", code, [...hrefs][0]);
    for (const { code, href } of p.hreflang) {
      if (href === p.finalUrl) continue;
      const state = targetProblem(ctx, href);
      if (state === NOT_CHECKED) {
        notChecked++;
        continue;
      }
      if (state !== "ok") {
        issue(p, `target ${state}`, code, href);
        continue;
      }
      const target = ctx.lookup(href)!;
      if (!target.hreflang.some((h) => h.href === p.finalUrl)) issue(p, "no return link", code, href);
    }
  }
  const notes: string[] = [];
  if (withTags.length > 0) notes.push(`x-default on ${xDefault} of ${withTags.length} pages with hreflang.`);
  if (notChecked > 0) notes.push(`${plural(notChecked, "hreflang target")} ${NOT_CHECKED} (not fetched in this run).`);
  return {
    key: "hreflang",
    title: "hreflang",
    failing: failing.size,
    summary:
      withTags.length === 0
        ? "no hreflang tags on crawled pages"
        : `${plural(failing.size, "page")} of ${withTags.length} with hreflang have issues; codes: ${[...codes.keys()].sort().join(", ")}`,
    notes,
    tables: [
      { title: "Languages", columns: ["Code", "Pages"], rows: [...codes].sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0])).map(([c, s]) => [c, `${s.size}`]) },
      { title: "Issues", columns: ["URL", "Issue", "Code", "Target"], rows },
    ],
  };
}

function internalLinks(ctx: Context): Section {
  const fewest = ctx.indexable
    .filter((p) => p.finalUrl !== ctx.startUrl && p.url !== ctx.startUrl)
    .map((p) => ({ p, n: Math.max(inboundCount(ctx, p.url), inboundCount(ctx, p.finalUrl)) }))
    .sort((a, b) => a.n - b.n)
    .filter((x) => x.n <= 1);
  const weak = fewest.length;

  const broken: string[][] = [];
  let notChecked = 0;
  const targets = new Set<string>();
  for (const p of ctx.content) for (const l of p.links) targets.add(l);
  for (const t of targets) {
    const rec = ctx.lookup(t);
    if (!rec) {
      notChecked++;
      continue;
    }
    if (rec.status === 200 || rec.status === "robots" || rec.status === "offsite") continue;
    broken.push([t, statusText(rec.status), ctx.inbound.get(t)?.[0] ?? "", `${inboundCount(ctx, t)}`]);
  }

  const variants = new Map<string, string[]>();
  for (const p of ctx.content) for (const v of p.variantLinks) variants.set(v, [...(variants.get(v) ?? []), p.finalUrl]);
  const variantPages = new Set([...variants.values()].flat()).size;

  const notes: string[] = [];
  if (notChecked > 0) notes.push(`${plural(notChecked, "linked URL")} ${NOT_CHECKED} (robots.txt, --include/--exclude or the page budget).`);
  return {
    key: "links",
    title: "Internal links",
    failing: broken.length + variantPages,
    summary: `${plural(broken.length, "broken target")}; ${plural(variantPages, "page")} ${verb(variantPages, "links", "link")} to a host variant; ${plural(weak, "indexable page")} ${verb(weak, "has", "have")} one inbound link or none`,
    notes,
    tables: [
      { title: "Fewest inbound links", columns: ["URL", "Inbound links"], rows: fewest.map(({ p, n }) => [p.finalUrl, `${n}`]) },
      { title: "Broken links", columns: ["Target", "Status", "Linked from", "Links"], rows: broken },
      {
        title: "Links to host variants",
        columns: ["Target", "Pages", "Linked from"],
        rows: [...variants].sort((a, b) => b[1].length - a[1].length).map(([v, from]) => [v, `${from.length}`, from[0]]),
      },
    ],
  };
}

function orphans(ctx: Context): Section {
  if (!ctx.sitemapRead) {
    return { key: "orphans", title: "Orphan pages", failing: 0, summary: "no sitemap read; orphans not checked", notes: [], tables: [] };
  }
  const origin = ctx.origin;
  // The start URL is reached by definition; it needs no inbound link.
  const candidates = ctx.sitemaps.urls.filter((u) => u.url !== ctx.startUrl && new URL(u.url).origin === origin && inboundCount(ctx, u.url) === 0);
  const rows = candidates.map((u) => [u.url, (() => {
    const rec = ctx.lookup(u.url);
    return rec ? statusText(rec.status) : NOT_CHECKED;
  })()]);
  const crawled = ctx.content.length;
  const label = ctx.budgetHit ? `no link found from the ${crawled} crawled pages` : "no inbound link";
  return {
    key: "orphans",
    title: "Orphan pages",
    failing: candidates.length,
    summary: `${plural(candidates.length, "sitemap URL")} with ${label}`,
    notes: ctx.budgetHit ? [`The page budget ran out, so a link from an uncrawled page may exist.`] : [],
    tables: [{ columns: ["URL", "Status"], rows }],
  };
}

function coverage(ctx: Context): Section {
  const files: Table = {
    title: "Sitemaps",
    columns: ["Sitemap", "State", "URLs"],
    rows: ctx.sitemaps.files.map((f) => [f.url, f.reason ? `${f.state}: ${f.reason}` : f.state, `${f.urls}`]),
  };
  if (!ctx.sitemapRead) {
    return { key: "coverage", title: "Sitemap coverage", failing: 0, summary: "no sitemap read", notes: [], tables: [files] };
  }
  const missing = ctx.indexable.filter((p) => !ctx.inSitemap.has(p.finalUrl) && !ctx.inSitemap.has(p.url));
  const problems: string[][] = [];
  let notChecked = 0;
  for (const { url } of ctx.sitemaps.urls) {
    const rec = ctx.lookup(url);
    if (!rec) {
      notChecked++;
      continue;
    }
    if (rec.redirects.length > 0 && rec.url === url) problems.push([url, "redirects", rec.finalUrl]);
    else if (rec.status !== 200) problems.push([url, `status ${statusText(rec.status)}`, ""]);
    else if (rec.noindex) problems.push([url, "noindex", ""]);
    else if (rec.html && rec.canonicals.some((c) => c !== rec.finalUrl)) problems.push([url, "canonical points elsewhere", rec.canonicals[0]]);
  }
  const notes: string[] = [];
  if (ctx.sitemaps.truncated) notes.push("A sitemap cap was reached (50 files or 50,000 URLs); later URLs were not read.");
  if (notChecked > 0) notes.push(`${plural(notChecked, "sitemap URL")} ${NOT_CHECKED} (past the page budget).`);
  return {
    key: "coverage",
    title: "Sitemap coverage",
    failing: missing.length + problems.length,
    summary: `${plural(ctx.sitemaps.urls.length, "URL")} in ${plural(ctx.sitemaps.files.filter((f) => f.state === "read").length, "sitemap")}; ${plural(missing.length, "indexable crawled page")} missing from them; ${plural(problems.length, "listed URL")} with a problem (redirect, error, noindex, other canonical)`,
    notes,
    tables: [
      files,
      { title: "Indexable pages missing from every sitemap", columns: ["URL"], rows: missing.map((p) => [p.finalUrl]) },
      { title: "Sitemap URLs with problems", columns: ["URL", "Issue", "Target"], rows: problems },
    ],
  };
}

function structuredData(ctx: Context): Section {
  const types = new Map<string, number>();
  for (const p of ctx.content) for (const t of p.schemaTypes) types.set(t, (types.get(t) ?? 0) + 1);
  const without = ctx.content.filter((p) => p.jsonLd === 0);
  const broken = ctx.content.filter((p) => p.jsonLdErrors > 0);
  return {
    key: "schema",
    title: "Structured data",
    failing: broken.length,
    summary: `${plural(types.size, "schema.org type")}; ${without.length} of ${ctx.content.length} pages without JSON-LD; ${broken.length} with JSON-LD that does not parse`,
    notes: [],
    tables: [
      { title: "Types", columns: ["Type", "Pages"], rows: [...types].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t, n]) => [t, `${n}`]) },
      { title: "JSON-LD that does not parse", columns: ["URL", "Broken blocks"], rows: broken.map((p) => [p.finalUrl, `${p.jsonLdErrors}`]) },
      { title: "Pages without JSON-LD", columns: ["URL"], rows: without.map((p) => [p.finalUrl]) },
    ],
  };
}
