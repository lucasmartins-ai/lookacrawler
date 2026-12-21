/**
 * Deterministic GEO report: counts and tables only. The calling model turns it
 * into advice. Markdown is the default because escaped JSON costs more tokens.
 */

import { hostMatches, type BrandConfig, type BrandEntity, type Capture } from "./capture.js";
import { mentionsFor, type PageExtract, type PageFormat } from "./features.js";
import type { BotRole } from "./bots-data.js";
import type { BotsResult } from "./bots.js";
import type { PageRow } from "./store.js";

export const MIN_GROUP = 10;
const FORMATS: PageFormat[] = ["listicle", "comparison", "review", "guide", "forum", "video", "product", "other"];
const DAY_MS = 86_400_000;

export interface ReportInput {
  config: BrandConfig;
  captures: Capture[];
  pages: Map<string, PageRow>;
  bots: BotsResult | null;
  limit?: number;
  detail?: boolean;
  now?: number;
}

type Kind = "brand" | "competitor" | "third";

export interface GroupStats {
  pages: number;
  medianWords: number | null;
  formats: Partial<Record<PageFormat, number>>;
  withTable: number | null;
  withFaq: number | null;
  medianAgeDays: number | null;
  mentionsCompetitor: number | null;
}

export interface ReportData {
  scope: { brand: string; market: string; captures: number; prompts: number; runsPerPrompt: [number, number]; from: string | null; to: string | null; engines: string[] };
  missingPrompts: string[];
  brandStatus: Array<{ prompt: string; runs: number; cited: number; named: number; brandRetrieved: number | null }>;
  queries: { available: boolean; rows: Array<{ query: string; prompts: number; runs: number }> };
  domains: Array<{ domain: string; kind: Kind; seen: number; cited: number; citedShare: number; namesBrand: boolean | null; namesCompetitor: boolean | null }>;
  comparison: { enough: boolean; cited: GroupStats; dropped: GroupStats; pages: Array<{ url: string; group: "cited" | "dropped"; format: PageFormat; words: number }> };
  placements: Array<{ url: string; cited: number; retrieved: number; competitors: string[] }>;
  notFetched: Record<string, number>;
  crawlerAccess:
    | { origin: string; robots: string; llmsTxt: boolean | null; byRole: Record<BotRole, { allowed: string[]; blocked: string[] }>; jsOnlyShare: number | null }
    | { error: string }
    | null;
  answers?: Array<{ prompt: string; capturedAt: string; answer: string }>;
}

export function buildReport(input: ReportInput): { data: ReportData; markdown: string } {
  const data = buildData(input);
  const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit >= 1 ? Math.floor(input.limit) : 15;
  return { data, markdown: renderMarkdown(data, limit) };
}

/** Every URL a report needs features for: cited and retrieved, brand pages included. */
export function urlsInScope(captures: Capture[]): string[] {
  const urls = new Set<string>();
  for (const c of captures) {
    for (const s of c.cited) urls.add(s.url);
    for (const s of c.retrieved ?? []) urls.add(s.url);
  }
  return [...urls];
}

function buildData(input: ReportInput): ReportData {
  const { config, captures, pages } = input;
  const now = input.now ?? Date.now();
  const brand = config.brand;
  const competitors = config.competitors;
  const kindOf = (domain: string): Kind =>
    brand.domains.some((d) => hostMatches(domain, d))
      ? "brand"
      : competitors.some((c) => c.domains.some((d) => hostMatches(domain, d)))
        ? "competitor"
        : "third";
  const brandPattern = entityRegex(brand);
  const pageOk = (url: string): PageExtract | null => {
    const row = pages.get(url);
    return row && row.status === "ok" ? row.page : null;
  };
  const namesBrand = (p: PageExtract) => {
    const m = mentionsFor(p, brand);
    return m.count > 0 || m.links > 0;
  };
  const namedCompetitors = (p: PageExtract) =>
    competitors.filter((c) => {
      const m = mentionsFor(p, c);
      return m.count > 0 || m.links > 0;
    });

  // Scope and prompts.
  const byPrompt = new Map<string, Capture[]>();
  for (const c of captures) {
    const key = c.prompt.trim();
    byPrompt.set(key, [...(byPrompt.get(key) ?? []), c]);
  }
  const runs = [...byPrompt.values()].map((list) => list.length);
  const dates = captures.map((c) => c.capturedAt).sort();
  const seenPrompts = new Set([...byPrompt.keys()].map((p) => p.toLowerCase()));
  const missingPrompts = config.prompts.filter((p) => !seenPrompts.has(p.trim().toLowerCase()));

  const brandStatus = [...byPrompt.entries()].map(([prompt, list]) => {
    const withRetrieved = list.filter((c) => c.retrieved !== null);
    return {
      prompt,
      runs: list.length,
      cited: list.filter((c) => c.cited.some((s) => kindOf(s.domain) === "brand")).length,
      named: list.filter((c) => {
        brandPattern.lastIndex = 0;
        return brandPattern.test(c.answer);
      }).length,
      brandRetrieved: withRetrieved.length === 0 ? null : withRetrieved.filter((c) => c.retrieved!.some((s) => kindOf(s.domain) === "brand")).length,
    };
  });

  // Fan-out queries.
  const queryRows = new Map<string, { query: string; prompts: Set<string>; runs: number }>();
  let queriesAvailable = false;
  for (const c of captures) {
    if (c.queries === null) continue;
    queriesAvailable = true;
    for (const q of c.queries) {
      const key = q.trim().toLowerCase();
      if (!key) continue;
      const row = queryRows.get(key) ?? { query: q.trim(), prompts: new Set<string>(), runs: 0 };
      row.prompts.add(c.prompt.trim());
      row.runs++;
      queryRows.set(key, row);
    }
  }

  // URL and domain counts, per capture.
  const citedCount = new Map<string, number>();
  const retrievedCount = new Map<string, number>();
  const domainSeen = new Map<string, number>();
  const domainCited = new Map<string, number>();
  const domainUrls = new Map<string, Set<string>>();
  for (const c of captures) {
    const seen = new Set<string>();
    const cited = new Set<string>();
    for (const s of c.cited) {
      citedCount.set(s.url, (citedCount.get(s.url) ?? 0) + 1);
      seen.add(s.domain);
      cited.add(s.domain);
      domainUrls.set(s.domain, (domainUrls.get(s.domain) ?? new Set()).add(s.url));
    }
    for (const s of c.retrieved ?? []) {
      retrievedCount.set(s.url, (retrievedCount.get(s.url) ?? 0) + 1);
      seen.add(s.domain);
      domainUrls.set(s.domain, (domainUrls.get(s.domain) ?? new Set()).add(s.url));
    }
    for (const d of seen) domainSeen.set(d, (domainSeen.get(d) ?? 0) + 1);
    for (const d of cited) domainCited.set(d, (domainCited.get(d) ?? 0) + 1);
  }

  const domains = [...domainSeen.entries()].map(([domain, seen]) => {
    const fetched = [...(domainUrls.get(domain) ?? [])].map(pageOk).filter((p): p is PageExtract => p !== null);
    const cited = domainCited.get(domain) ?? 0;
    return {
      domain,
      kind: kindOf(domain),
      seen,
      cited,
      citedShare: round2(cited / seen),
      namesBrand: fetched.length === 0 ? null : fetched.some(namesBrand),
      namesCompetitor: fetched.length === 0 ? null : fetched.some((p) => namedCompetitors(p).length > 0),
    };
  });
  domains.sort((a, b) => b.cited - a.cited || b.seen - a.seen || a.domain.localeCompare(b.domain));

  // Cited against dropped, brand pages excluded.
  const allUrls = new Set([...citedCount.keys(), ...retrievedCount.keys()]);
  const citedPages: Array<[string, PageExtract]> = [];
  const droppedPages: Array<[string, PageExtract]> = [];
  for (const url of allUrls) {
    if (kindOf(new URL(url).hostname) === "brand") continue;
    const page = pageOk(url);
    if (!page) continue;
    if ((citedCount.get(url) ?? 0) > 0) citedPages.push([url, page]);
    else droppedPages.push([url, page]);
  }
  const enough = citedPages.length >= MIN_GROUP && droppedPages.length >= MIN_GROUP;
  const comparison = {
    enough,
    cited: groupStats(citedPages.map(([, p]) => p), now, (p) => namedCompetitors(p).length > 0),
    dropped: groupStats(droppedPages.map(([, p]) => p), now, (p) => namedCompetitors(p).length > 0),
    pages: enough
      ? []
      : [
          ...citedPages.map(([url, p]) => ({ url, group: "cited" as const, format: p.features.format, words: p.features.words })),
          ...droppedPages.map(([url, p]) => ({ url, group: "dropped" as const, format: p.features.format, words: p.features.words })),
        ],
  };

  // Third-party pages that name a competitor and not the brand.
  const placements: ReportData["placements"] = [];
  for (const url of allUrls) {
    if (kindOf(new URL(url).hostname) !== "third") continue;
    const page = pageOk(url);
    if (!page || namesBrand(page)) continue;
    const named = namedCompetitors(page).map((c) => c.name);
    if (named.length === 0) continue;
    placements.push({ url, cited: citedCount.get(url) ?? 0, retrieved: retrievedCount.get(url) ?? 0, competitors: named });
  }
  placements.sort((a, b) => b.cited - a.cited || b.competitors.length - a.competitors.length || b.retrieved - a.retrieved || a.url.localeCompare(b.url));

  const notFetched: Record<string, number> = {};
  for (const url of allUrls) {
    const row = pages.get(url);
    const status = row ? row.status : "not_fetched_yet";
    if (status !== "ok") notFetched[status] = (notFetched[status] ?? 0) + 1;
  }

  const data: ReportData = {
    scope: {
      brand: brand.name,
      market: config.market,
      captures: captures.length,
      prompts: byPrompt.size,
      runsPerPrompt: runs.length ? [Math.min(...runs), Math.max(...runs)] : [0, 0],
      from: dates[0] ?? null,
      to: dates[dates.length - 1] ?? null,
      engines: [...new Set(captures.map((c) => c.engine))].sort(),
    },
    missingPrompts,
    brandStatus,
    queries: {
      available: queriesAvailable,
      rows: [...queryRows.values()]
        .map((r) => ({ query: r.query, prompts: r.prompts.size, runs: r.runs }))
        .sort((a, b) => b.runs - a.runs || b.prompts - a.prompts || a.query.localeCompare(b.query)),
    },
    domains,
    comparison,
    placements,
    notFetched,
    crawlerAccess: crawlerAccess(input.bots),
  };
  if (input.detail) data.answers = captures.map((c) => ({ prompt: c.prompt, capturedAt: c.capturedAt, answer: c.answer }));
  return data;
}

function crawlerAccess(bots: BotsResult | null): ReportData["crawlerAccess"] {
  if (!bots) return null;
  if (!bots.ok) return { error: bots.reason };
  const byRole: Record<BotRole, { allowed: string[]; blocked: string[] }> = {
    search: { allowed: [], blocked: [] },
    user: { allowed: [], blocked: [] },
    training: { allowed: [], blocked: [] },
  };
  for (const b of bots.bots) byRole[b.role][b.rootAllowed ? "allowed" : "blocked"].push(b.token);
  const js = bots.js && "jsOnlyShare" in bots.js ? bots.js.jsOnlyShare : null;
  return { origin: bots.origin, robots: bots.robots, llmsTxt: bots.llmsTxt, byRole, jsOnlyShare: js };
}

function groupStats(pages: PageExtract[], now: number, namesCompetitor: (p: PageExtract) => boolean): GroupStats {
  const n = pages.length;
  if (n === 0) return { pages: 0, medianWords: null, formats: {}, withTable: null, withFaq: null, medianAgeDays: null, mentionsCompetitor: null };
  const formats: Partial<Record<PageFormat, number>> = {};
  for (const f of FORMATS) {
    const count = pages.filter((p) => p.features.format === f).length;
    if (count > 0) formats[f] = round2(count / n);
  }
  const ages = pages
    .map((p) => p.features.modified ?? p.features.published)
    .filter((d): d is string => d !== null)
    .map((d) => Date.parse(d))
    .filter((ms) => Number.isFinite(ms))
    .map((ms) => Math.max(0, Math.floor((now - ms) / DAY_MS)));
  return {
    pages: n,
    medianWords: median(pages.map((p) => p.features.words)),
    formats,
    withTable: round2(pages.filter((p) => p.features.tables > 0).length / n),
    withFaq: round2(pages.filter((p) => p.features.faq).length / n),
    medianAgeDays: median(ages),
    mentionsCompetitor: round2(pages.filter(namesCompetitor).length / n),
  };
}

function entityRegex(entity: BrandEntity): RegExp {
  const terms = [entity.name, ...entity.aliases].sort((a, b) => b.length - a.length);
  const alternation = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternation})(?![\\p{L}\\p{N}])`, "giu");
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ---------------------------------------------------------------- Markdown

export function shortUrl(url: string): string {
  const u = new URL(url);
  const text = `${u.hostname.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

const pct = (n: number | null) => (n === null ? "?" : `${Math.round(n * 100)}%`);
const yesNo = (b: boolean | null) => (b === null ? "?" : b ? "yes" : "no");
const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

function table(header: string[], rows: string[][]): string {
  return [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
}

function more(total: number, limit: number): string {
  return total > limit ? `\n${total - limit} more rows (raise --limit).` : "";
}

function renderMarkdown(d: ReportData, limit: number): string {
  const out: string[] = [];
  const s = d.scope;
  const runs = s.runsPerPrompt[0] === s.runsPerPrompt[1] ? `${s.runsPerPrompt[0]}` : `${s.runsPerPrompt[0]}-${s.runsPerPrompt[1]}`;
  out.push(`# GEO report: ${s.brand} (${s.market})`);
  out.push(
    `Captures ${s.captures}, prompts ${s.prompts}, runs per prompt ${runs}, engines ${s.engines.join(", ") || "none"}, ${s.from ? `${s.from.slice(0, 10)} to ${s.to!.slice(0, 10)}` : "no dates"}.`
  );
  if (d.missingPrompts.length) out.push(`Prompts in the config with no capture: ${d.missingPrompts.map((p) => `"${p}"`).join(", ")}.`);

  out.push("\n## Brand status");
  out.push(
    table(
      ["Prompt", "Runs", "Brand cited", "Brand named", "Brand pages retrieved"],
      d.brandStatus.slice(0, limit).map((r) => [r.prompt, `${r.runs}`, `${r.cited}`, `${r.named}`, r.brandRetrieved === null ? "?" : `${r.brandRetrieved}`])
    ) + more(d.brandStatus.length, limit)
  );

  out.push("\n## Fan-out queries");
  if (!d.queries.available) out.push("The captures carry no fan-out field.");
  else
    out.push(
      table(["Query", "Prompts", "Runs"], d.queries.rows.slice(0, limit).map((r) => [r.query, `${r.prompts}`, `${r.runs}`])) +
        more(d.queries.rows.length, limit)
    );

  out.push("\n## Domains");
  out.push(
    table(
      ["Domain", "Kind", "Seen", "Cited", "Cited share", "Names brand", "Names competitor"],
      d.domains.slice(0, limit).map((r) => [r.domain, r.kind, `${r.seen}`, `${r.cited}`, pct(r.citedShare), yesNo(r.namesBrand), yesNo(r.namesCompetitor)])
    ) + more(d.domains.length, limit)
  );

  out.push("\n## Cited against dropped (brand pages excluded)");
  const c = d.comparison;
  if (!c.enough) {
    out.push(`Too few pages for a pattern (cited ${c.cited.pages}, dropped ${c.dropped.pages}; ${MIN_GROUP} each needed). Pages:`);
    out.push(
      table(["Page", "Group", "Format", "Words"], c.pages.slice(0, limit).map((p) => [shortUrl(p.url), p.group, p.format, `${p.words}`])) +
        more(c.pages.length, limit)
    );
  } else {
    const fmt = (g: GroupStats) =>
      FORMATS.filter((f) => g.formats[f])
        .map((f) => `${f} ${pct(g.formats[f]!)}`)
        .join(", ") || "none";
    const num = (n: number | null) => (n === null ? "?" : `${n}`);
    out.push(
      table(
        ["", "Cited", "Dropped"],
        [
          ["Pages", `${c.cited.pages}`, `${c.dropped.pages}`],
          ["Median words", num(c.cited.medianWords), num(c.dropped.medianWords)],
          ["Formats", fmt(c.cited), fmt(c.dropped)],
          ["With a table", pct(c.cited.withTable), pct(c.dropped.withTable)],
          ["With FAQ schema", pct(c.cited.withFaq), pct(c.dropped.withFaq)],
          ["Median age (days)", num(c.cited.medianAgeDays), num(c.dropped.medianAgeDays)],
          ["Names a competitor", pct(c.cited.mentionsCompetitor), pct(c.dropped.mentionsCompetitor)],
        ]
      )
    );
  }

  out.push("\n## Placement targets");
  if (d.placements.length === 0) out.push("No fetched third-party page names a competitor without the brand.");
  else
    out.push(
      table(
        ["Page", "Cited", "Retrieved", "Competitors named"],
        d.placements.slice(0, limit).map((p) => [shortUrl(p.url), `${p.cited}`, `${p.retrieved}`, p.competitors.join(", ")])
      ) + more(d.placements.length, limit)
    );

  const nf = Object.entries(d.notFetched).sort(([a], [b]) => a.localeCompare(b));
  if (nf.length) out.push(`\n## Not fetched\n${nf.map(([k, v]) => `${k} ${v}`).join(", ")}.`);

  if (d.crawlerAccess) {
    out.push("\n## AI crawler access");
    const a = d.crawlerAccess;
    if ("error" in a) out.push(`Not checked: ${a.error}`);
    else {
      out.push(`${a.origin}: robots.txt ${a.robots}, llms.txt ${yesNo(a.llmsTxt)}${a.jsOnlyShare === null ? "" : `, text that needs JavaScript ${pct(a.jsOnlyShare)}`}.`);
      for (const role of ["search", "user", "training"] as const) {
        const r = a.byRole[role];
        out.push(`- ${role}: allowed ${r.allowed.join(", ") || "none"}; blocked ${r.blocked.join(", ") || "none"}`);
      }
    }
  }

  if (d.answers) {
    out.push("\n## Answers");
    for (const a of d.answers) out.push(`### ${a.prompt} (${a.capturedAt.slice(0, 10)})\n${a.answer}`);
  }
  return out.join("\n") + "\n";
}
