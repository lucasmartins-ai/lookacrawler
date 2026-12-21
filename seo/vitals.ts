/**
 * `seo vitals`: Core Web Vitals for one URL from the PageSpeed Insights API.
 * Field data (Chrome UX Report, the last 28 days of real visits) and lab data
 * (one Lighthouse run) are reported apart, never mixed.
 */
import { classifyFailure, failureEnvelope, type FailureStatus } from "../errors.js";
import { fetchDocument } from "../extractor.js";
import { table } from "../report-format.js";
import { validateTargetUrl } from "../security.js";

export const PSI_ENDPOINT = "https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed";
export const PAGESPEED_KEY_ENV = "LOOKACRAWLER_PAGESPEED_KEY";
export const STRATEGIES = ["mobile", "desktop"] as const;
export type Strategy = (typeof STRATEGIES)[number];

export interface FieldMetric {
  metric: "LCP" | "INP" | "CLS" | "FCP" | "TTFB";
  /** 75th percentile: milliseconds, or the unitless score for CLS. */
  p75: number;
  /** PSI's own value: FAST, AVERAGE, SLOW or NONE. */
  category: string;
}

export interface FieldData {
  /** The URL, URL pattern or origin the numbers describe. */
  id: string;
  overall: string;
  /** The URL had too few visits of its own, so Google answered with origin data. */
  originFallback: boolean;
  metrics: FieldMetric[];
}

export interface LabData {
  score: number | null;
  lcpMs: number | null;
  cls: number | null;
  tbtMs: number | null;
  fcpMs: number | null;
  speedIndexMs: number | null;
  serverResponseMs: number | null;
  lighthouseVersion: string;
  analysisMs: number | null;
  finalUrl: string;
  runtimeError?: string;
}

export interface VitalsReport {
  url: string;
  strategy: Strategy;
  keyed: boolean;
  analyzedAt: string;
  field: { url: FieldData | null; origin: FieldData | null };
  lab: LabData | null;
}

export type VitalsOutcome = { ok: true; data: VitalsReport } | { ok: false; status: FailureStatus; reason: string };

export interface VitalsOptions {
  url: string;
  strategy?: string;
  /** Defaults to process.env.LOOKACRAWLER_PAGESPEED_KEY. */
  apiKey?: string;
  /** Test seam. */
  fetcher?: typeof fetchDocument;
}

// CrUX metric keys as PSI names them; INP had an EXPERIMENTAL_ prefix until 2024.
const FIELD_KEYS: Array<[FieldMetric["metric"], string[]]> = [
  ["LCP", ["LARGEST_CONTENTFUL_PAINT_MS"]],
  ["INP", ["INTERACTION_TO_NEXT_PAINT", "EXPERIMENTAL_INTERACTION_TO_NEXT_PAINT"]],
  ["CLS", ["CUMULATIVE_LAYOUT_SHIFT_SCORE"]],
  ["FCP", ["FIRST_CONTENTFUL_PAINT_MS"]],
  ["TTFB", ["EXPERIMENTAL_TIME_TO_FIRST_BYTE", "TIME_TO_FIRST_BYTE"]],
];

type Json = Record<string, any>;

function readField(block: unknown): FieldData | null {
  if (!block || typeof block !== "object") return null;
  const b = block as Json;
  const raw = b.metrics && typeof b.metrics === "object" ? (b.metrics as Json) : {};
  const metrics: FieldMetric[] = [];
  for (const [metric, keys] of FIELD_KEYS) {
    const m = keys.map((k) => raw[k]).find((v) => v && typeof v.percentile === "number");
    if (!m) continue;
    // PSI types percentile as an integer, so CLS arrives multiplied by 100 (0.05 is 5).
    metrics.push({ metric, p75: metric === "CLS" ? m.percentile / 100 : m.percentile, category: String(m.category ?? "NONE") });
  }
  if (metrics.length === 0) return null;
  return { id: String(b.id ?? b.initial_url ?? ""), overall: String(b.overall_category ?? "NONE"), originFallback: b.origin_fallback === true, metrics };
}

function audit(audits: Json, id: string): number | null {
  const v = audits?.[id]?.numericValue;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function readLab(block: unknown): LabData | null {
  if (!block || typeof block !== "object") return null;
  const lr = block as Json;
  const audits = (lr.audits ?? {}) as Json;
  const score = lr.categories?.performance?.score;
  return {
    score: typeof score === "number" ? score : null,
    lcpMs: audit(audits, "largest-contentful-paint"),
    cls: audit(audits, "cumulative-layout-shift"),
    tbtMs: audit(audits, "total-blocking-time"),
    fcpMs: audit(audits, "first-contentful-paint"),
    speedIndexMs: audit(audits, "speed-index"),
    serverResponseMs: audit(audits, "server-response-time"),
    lighthouseVersion: String(lr.lighthouseVersion ?? ""),
    analysisMs: typeof lr.timing?.total === "number" ? lr.timing.total : null,
    finalUrl: String(lr.finalDisplayedUrl ?? lr.finalUrl ?? lr.requestedUrl ?? ""),
    ...(lr.runtimeError?.code ? { runtimeError: `${lr.runtimeError.code}: ${lr.runtimeError.message ?? ""}`.trim() } : {}),
  };
}

/** The PSI JSON as a report. Exported for tests. */
export function parsePsi(body: Json, url: string, strategy: Strategy, keyed: boolean): VitalsReport {
  return {
    url,
    strategy,
    keyed,
    analyzedAt: String(body.analysisUTCTimestamp ?? ""),
    field: { url: readField(body.loadingExperience), origin: readField(body.originLoadingExperience) },
    lab: readLab(body.lighthouseResult),
  };
}

function httpStatus(message: string): number | null {
  const m = /^HTTP (\d{3})\b|HTTP Status (\d{3})\b/.exec(message);
  return m ? Number(m[1] ?? m[2]) : null;
}

const SET_KEY = `Set ${PAGESPEED_KEY_ENV} to a Google Cloud API key with the PageSpeed Insights API enabled.`;

function psiFailure(err: unknown, keyed: boolean): { ok: false; status: FailureStatus; reason: string } {
  const message = err instanceof Error ? err.message : String(err);
  const status = httpStatus(message);
  if (status === 400) return { ok: false, status: "http_error", reason: "PageSpeed Insights could not load the page (HTTP 400): check that the URL is public and answers." };
  if (status === 403) return { ok: false, status: "http_error", reason: `PageSpeed Insights refused the key (HTTP 403): it is invalid, restricted, or the PageSpeed Insights API is not enabled for its project.` };
  if (status === 429) {
    return keyed
      ? { ok: false, status: "http_error", reason: "PageSpeed Insights quota exhausted for this key (HTTP 429). Wait, or raise the quota in Google Cloud." }
      : { ok: false, status: "http_error", reason: `PageSpeed Insights refused a call without a key (HTTP 429, quota). ${SET_KEY}` };
  }
  if (status !== null) return { ok: false, status: "http_error", reason: `PageSpeed Insights answered HTTP ${status}.` };
  return { ok: false, status: classifyFailure(message), reason: `PageSpeed Insights call failed: ${message}` };
}

export async function runVitals(options: VitalsOptions): Promise<VitalsOutcome> {
  const strategy = (options.strategy ?? "mobile") as Strategy;
  if (!STRATEGIES.includes(strategy)) return { ok: false, status: "invalid_input", reason: `--strategy must be mobile or desktop, got "${options.strategy}".` };
  const key = (options.apiKey ?? process.env[PAGESPEED_KEY_ENV] ?? "").trim();
  // Whatever happens, the key never leaves this function in text.
  const scrub = <T extends { reason?: string }>(o: T): T => (key && o.reason ? { ...o, reason: o.reason.replaceAll(key, "[key]") } : o);

  try {
    await validateTargetUrl(options.url);
  } catch (err) {
    return scrub(failureEnvelope(err));
  }

  const query = new URLSearchParams({ url: options.url, strategy, category: "PERFORMANCE" });
  const headers: Record<string, string> = { Accept: "application/json" };
  // A header, not ?key=: a key in a URL ends up in logs and error messages.
  if (key) headers["X-goog-api-key"] = key;
  let text: string;
  try {
    const doc = await (options.fetcher ?? fetchDocument)(`${PSI_ENDPOINT}?${query}`, {
      timeoutMs: 60_000,
      headers,
      // The PSI JSON has a captchaResult field the challenge scan would misread as a bot wall.
      scanChallenge: false,
    });
    text = doc.text;
  } catch (err) {
    return scrub(psiFailure(err, !!key));
  }
  let body: Json;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, status: "parse_error", reason: "PageSpeed Insights did not answer with JSON." };
  }
  if (!body || typeof body !== "object" || body.error) {
    return scrub({ ok: false as const, status: "http_error" as const, reason: `PageSpeed Insights error: ${String(body?.error?.message ?? "unknown")}` });
  }
  return { ok: true, data: parsePsi(body, options.url, strategy, !!key) };
}

const CATEGORY: Record<string, string> = { FAST: "good", AVERAGE: "needs improvement", SLOW: "poor", NONE: "not rated" };
const label = (c: string) => CATEGORY[c] ?? c.toLowerCase();
const ms = (v: number | null) => (v === null ? "n/a" : `${Math.round(v)} ms`);

function fieldSection(title: string, data: FieldData | null): string[] {
  const out = [`## ${title}`];
  if (!data) return [...out, "No field data in this response."];
  out.push(`${data.id ? `\`${data.id}\`. ` : ""}Overall: ${label(data.overall)}.`);
  if (data.originFallback) out.push("Google fell back to origin data: this URL has too few visits of its own.");
  const rows = data.metrics.map((m) => [m.metric, m.metric === "CLS" ? m.p75.toFixed(2) : `${m.p75} ms`, label(m.category)]);
  out.push("", table(["Metric", "p75", "Category"], rows));
  return out;
}

export function renderVitalsMarkdown(r: VitalsReport): string {
  let host = r.url;
  try {
    host = new URL(r.url).hostname;
  } catch {}
  const out = [`# Core Web Vitals: ${host} (${r.strategy})`];
  const lab = r.lab;
  out.push(
    `PageSpeed Insights${r.analyzedAt ? `, analysed ${r.analyzedAt}` : ""}${lab?.lighthouseVersion ? `, Lighthouse ${lab.lighthouseVersion}` : ""}.${r.keyed ? "" : " Called without an API key."}`,
    ""
  );
  out.push(...fieldSection("Field data: this URL (Chrome UX Report, last 28 days of real visits)", r.field.url), "");
  out.push(...fieldSection("Field data: whole origin", r.field.origin), "");
  out.push(`## Lab data (one Lighthouse run, simulated ${r.strategy} device)`);
  if (!lab) {
    out.push("No lab data in this response.");
  } else {
    if (lab.runtimeError) out.push(`Lighthouse reported an error: ${lab.runtimeError}`);
    out.push(
      table(
        ["Metric", "Value"],
        [
          ["Performance score", lab.score === null ? "n/a" : String(Math.round(lab.score * 100))],
          ["LCP", ms(lab.lcpMs)],
          ["CLS", lab.cls === null ? "n/a" : lab.cls.toFixed(2)],
          ["Total Blocking Time", ms(lab.tbtMs)],
          ["FCP", ms(lab.fcpMs)],
          ["Speed Index", ms(lab.speedIndexMs)],
          ["Server response time", ms(lab.serverResponseMs)],
        ]
      )
    );
    if (lab.analysisMs !== null) out.push(`Analysis took ${(lab.analysisMs / 1000).toFixed(1)} s.`);
  }
  out.push("", "INP exists only as field data; Total Blocking Time is its lab stand-in.");
  return out.join("\n") + "\n";
}
