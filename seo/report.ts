/**
 * SEO audit report: counts and tables only. Markdown by default; JSON carries
 * the same tables with full URLs.
 */
import { more, shortUrl, table } from "../report-format.js";
import type { Section, Table } from "./checks.js";
import type { Hop } from "./page.js";

export interface AuditScope {
  startUrl: string;
  finalUrl: string;
  startRedirects: Hop[];
  /** Pages fetched by following links, and sitemap URLs fetched with the budget left over. */
  linkPages: number;
  sitemapPages: number;
  /** Canonical and hreflang targets fetched off the crawl. */
  verified: number;
  maxPages: number;
  maxDepth: number;
  budgetHit: boolean;
  robots: string;
  sitemapsRead: number;
  sitemapFiles: number;
  durationMs: number;
}

export interface AuditReport {
  scope: AuditScope;
  summary: Array<{ check: string; failing: number; detail: string }>;
  sections: Array<Omit<Section, "tables"> & { tables: ReportTable[] }>;
}

/** A table cut to --limit rows; `total` is the row count before the cut. */
export type ReportTable = Table & { total: number };

export const DEFAULT_LIMIT = 15;

export function buildAuditReport(scope: AuditScope, sections: Section[], limit = DEFAULT_LIMIT): AuditReport {
  const n = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : DEFAULT_LIMIT;
  return {
    scope,
    summary: sections.map((s) => ({ check: s.title, failing: s.failing, detail: s.summary })),
    sections: sections.map((s) => ({ ...s, tables: s.tables.map((t) => ({ ...t, rows: t.rows.slice(0, n), total: t.rows.length })) })),
  };
}

export function renderAuditMarkdown(report: AuditReport): string {
  const s = report.scope;
  const host = new URL(s.finalUrl).hostname;
  const cellText = (c: string) => (/^https?:\/\//.test(c) ? shortUrl(c, host) : c);
  const out: string[] = [];
  out.push(`# SEO audit: ${host}`);
  const start =
    s.startRedirects.length > 0 ? `Start ${s.startUrl} → ${s.finalUrl} (${s.startRedirects.map((h) => h.status).join(" → ")}).` : `Start ${s.finalUrl}.`;
  const fetched = s.linkPages + s.sitemapPages;
  out.push(
    [
      start,
      `${fetched} pages fetched (${s.linkPages} by links, ${s.sitemapPages} from sitemaps only), ${s.verified} canonical or hreflang targets checked.`,
      `Budget ${s.maxPages} pages, depth ${s.maxDepth}: ${s.budgetHit ? "reached" : "not reached"}.`,
      `robots.txt: ${s.robots}. Sitemap files read: ${s.sitemapsRead} of ${s.sitemapFiles}. ${(s.durationMs / 1000).toFixed(1)} s.`,
    ].join(" ")
  );
  if (s.budgetHit) {
    out.push(`> The page budget ran out. Pages past it were not fetched: they are listed as "not checked", never as missing or broken. Raise --max-pages for a full picture.`);
  }

  out.push("\n## Summary");
  out.push(table(["Check", "Failing", "Detail"], report.summary.map((r) => [r.check, `${r.failing}`, r.detail])));

  for (const section of report.sections) {
    out.push(`\n## ${section.title}`);
    out.push(`${capitalize(section.summary)}.`);
    for (const note of section.notes) out.push(note);
    const tables = section.tables.filter((t) => t.total > 0);
    for (const t of tables) {
      if (t.title) out.push(`\n### ${t.title}`);
      out.push(table(t.columns, t.rows.map((r) => r.map(cellText))) + more(t.total, t.rows.length));
    }
  }
  return `${out.join("\n")}\n`;
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
