/**
 * geo analyze: ingest files, fetch the pages they name, print the report.
 * Network steps are injectable so tests run offline.
 */

import { fetchDocument } from "../extractor.js";
import { loadRobots, type Robots } from "../robots.js";
import { loadBrandConfig, type BrandConfig } from "./capture.js";
import { checkAiBots, type BotsResult } from "./bots.js";
import { extractPage } from "./features.js";
import { ingestFile } from "./ingest.js";
import { buildReport, urlsInScope, type ReportData } from "./report.js";
import { openGeoStore, type GeoStore, type PageRow, type PageStatus } from "./store.js";

export interface AnalyzeOptions {
  files: string[];
  config: string;
  format?: "md" | "json";
  limit?: number;
  maxAgeDays?: number;
  detail?: boolean;
  /** false: report from stored pages only (--no-fetch). */
  fetch?: boolean;
  now?: number;
  /** Files refused before analyze saw them (an MCP path outside LOOKACRAWLER_GEO_DIR). */
  skipped?: Skipped[];
}

export interface Skipped {
  file: string;
  status: "unknown_shape" | "error";
  detail: string;
}

export type AnalyzeResult =
  | { ok: true; format: "md"; report: string; skipped: Skipped[]; persistent: boolean }
  | { ok: true; format: "json"; data: ReportData; skipped: Skipped[]; persistent: boolean }
  | { ok: false; status: "unknown_shape"; file: string; seenKeys: string[] }
  | { ok: false; status: "error"; reason: string };

export type FetchOutcome = { status: "ok"; html: string; finalUrl: string } | { status: Exclude<PageStatus, "ok"> };

export interface AnalyzeDeps {
  store: () => Promise<GeoStore>;
  fetchPage: (url: string) => Promise<FetchOutcome>;
  bots: (target: string) => Promise<BotsResult>;
}

const DAY_MS = 86_400_000;
const CONCURRENCY = 4;

export async function analyze(options: AnalyzeOptions, deps: AnalyzeDeps = defaultDeps()): Promise<AnalyzeResult> {
  let config: BrandConfig;
  try {
    config = await loadBrandConfig(options.config);
  } catch (err) {
    return { ok: false, status: "error", reason: err instanceof Error ? err.message : String(err) };
  }
  const store = await deps.store();
  const brandKey = config.brand.domains[0];

  const skipped: Skipped[] = [...(options.skipped ?? [])];
  let firstFailure: AnalyzeResult | null = skipped.length ? { ok: false, status: "error", reason: `${skipped[0].file}: ${skipped[0].detail}` } : null;
  for (const file of options.files) {
    const result = await ingestFile(file, config.market);
    if (result.ok) {
      store.saveCaptures(brandKey, result.captures);
      continue;
    }
    const failure: AnalyzeResult =
      result.status === "unknown_shape"
        ? { ok: false, status: "unknown_shape", file, seenKeys: result.seenKeys }
        : { ok: false, status: "error", reason: `${file}: ${result.reason}` };
    firstFailure ??= failure;
    skipped.push({
      file,
      status: result.status,
      detail: result.status === "unknown_shape" ? `keys seen: ${result.seenKeys.join(", ")}` : result.reason,
    });
  }

  const captures = store.captures(brandKey, config.market);
  if (captures.length === 0) {
    return firstFailure ?? { ok: false, status: "error", reason: `No captures stored for ${config.brand.name} (${config.market}). Pass capture files.` };
  }

  const now = options.now ?? Date.now();
  const days = options.maxAgeDays;
  const maxAgeMs = (typeof days === "number" && Number.isFinite(days) && days >= 0 ? days : 7) * DAY_MS;
  const urls = urlsInScope(captures);
  if (options.fetch !== false) {
    const stale = urls.filter((url) => needsFetch(store.page(url), now, maxAgeMs));
    await pool(stale, CONCURRENCY, async (url) => {
      const outcome = await deps.fetchPage(url).catch((): FetchOutcome => ({ status: "error" }));
      let row: PageRow;
      if (outcome.status === "ok") {
        try {
          row = { url, fetchedAt: now, status: "ok", page: extractPage(outcome.html, outcome.finalUrl) };
        } catch {
          row = { url, fetchedAt: now, status: "error", page: null };
        }
      } else {
        row = { url, fetchedAt: now, status: outcome.status, page: null };
      }
      store.savePage(row);
    });
  }

  const pages = new Map<string, PageRow>();
  for (const url of urls) {
    const row = store.page(url);
    if (row) pages.set(url, row);
  }
  const bots = options.fetch === false ? null : await deps.bots(`https://${config.brand.domains[0]}/`).catch(
    (err): BotsResult => ({ ok: false, status: "error", reason: err instanceof Error ? err.message : String(err) })
  );

  const { data, markdown } = buildReport({ config, captures, pages, bots, limit: options.limit, detail: options.detail, now });
  const persistent = store.persistent;
  if (options.format === "json") return { ok: true, format: "json", data, skipped, persistent };
  const skippedNote = skipped.length
    ? `\n## Skipped files\n${skipped.map((s) => `- ${s.file}: ${s.status} (${s.detail})`).join("\n")}\n`
    : "";
  const storeNote = persistent ? "" : "\nThe lookacrawler database did not open: captures and pages from this run were not kept.\n";
  return { ok: true, format: "md", report: markdown + skippedNote + storeNote, skipped, persistent };
}

/**
 * Pages are reused until --max-age. Lasting answers (robots, not HTML, a 4xx)
 * also wait; transient ones (timeouts, 429, 5xx, anti-bot) retry every run.
 */
export function needsFetch(row: PageRow | null, now: number, maxAgeMs: number): boolean {
  if (!row) return true;
  const lasting = row.status === "ok" || row.status === "robots" || row.status === "not_html" || (/^http_4\d\d$/.test(row.status) && row.status !== "http_429");
  return !lasting || now - row.fetchedAt >= maxAgeMs;
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await work(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
}

function defaultDeps(): AnalyzeDeps {
  const robotsByOrigin = new Map<string, Promise<Robots>>();
  const robotsFor = (origin: string) => {
    let robots = robotsByOrigin.get(origin);
    if (!robots) {
      robots = loadRobots(origin);
      robotsByOrigin.set(origin, robots);
    }
    return robots;
  };
  return {
    store: openGeoStore,
    bots: (target) => checkAiBots(target),
    fetchPage: (url) => fetchWithRobots(url, robotsFor, 0),
  };
}

/**
 * Fetch one page under the robots.txt of every origin it passes through. A
 * redirect to another origin stops the fetch, loads that origin's robots.txt,
 * and starts again there (apex to www, http to https).
 */
async function fetchWithRobots(url: string, robotsFor: (origin: string) => Promise<Robots>, hops: number): Promise<FetchOutcome> {
  const origin = new URL(url).origin;
  const robots = await robotsFor(origin);
  // An unreachable robots.txt disallows everything (RFC 9309), but only until it answers again.
  if (!robots.isAllowed(url)) return { status: robots.state === "unreachable" ? "robots_unreachable" : "robots" };
  let crossOrigin: string | null = null;
  try {
    const doc = await fetchDocument(url, {
      timeoutMs: 15_000,
      allowRedirect: (next) => {
        if (new URL(next).origin === origin) return robots.isAllowed(next);
        crossOrigin = next;
        return false;
      },
    });
    if (!/html|xml/i.test(doc.contentType) && !/^\s*</.test(doc.text)) return { status: "not_html" };
    return { status: "ok", html: doc.text, finalUrl: doc.url ?? url };
  } catch (err) {
    if (crossOrigin !== null) return hops < 3 ? fetchWithRobots(crossOrigin, robotsFor, hops + 1) : { status: "error" };
    return { status: classifyFetchError(err) };
  }
}

export function classifyFetchError(err: unknown): Exclude<PageStatus, "ok"> {
  const message = err instanceof Error ? err.message : String(err);
  if (/disallowed by robots\.txt/i.test(message)) return "robots";
  if (/Anti-Bot protection/i.test(message)) return "blocked";
  const status = /^HTTP (\d{3})/.exec(message)?.[1];
  if (status) return `http_${Number(status)}`;
  return "error";
}
