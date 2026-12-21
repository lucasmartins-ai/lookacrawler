import { describe, expect, test } from "bun:test";
import type { fetchDocument } from "../extractor";
import { PSI_ENDPOINT, renderVitalsMarkdown, runVitals } from "./vitals";

const KEY = "AIzaTEST-not-a-real-key-0123456789";

// Trimmed and synthetic, in the shape PSI v5 returns.
const PSI_FULL = {
  kind: "pagespeedonline#result",
  captchaResult: "CAPTCHA_NOT_NEEDED",
  analysisUTCTimestamp: "2026-12-21T12:00:00.000Z",
  loadingExperience: {
    id: "https://example.com/",
    overall_category: "AVERAGE",
    metrics: {
      LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900, category: "AVERAGE" },
      INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: "FAST" },
      CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: "FAST" },
      FIRST_CONTENTFUL_PAINT_MS: { percentile: 1500, category: "FAST" },
      EXPERIMENTAL_TIME_TO_FIRST_BYTE: { percentile: 900, category: "AVERAGE" },
    },
  },
  originLoadingExperience: {
    id: "https://example.com",
    overall_category: "SLOW",
    metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 4100, category: "SLOW" } },
  },
  lighthouseResult: {
    lighthouseVersion: "12.6.0",
    finalUrl: "https://example.com/",
    categories: { performance: { score: 0.71 } },
    audits: {
      "largest-contentful-paint": { numericValue: 3100.4 },
      "cumulative-layout-shift": { numericValue: 0.012 },
      "total-blocking-time": { numericValue: 250 },
      "first-contentful-paint": { numericValue: 1700 },
      "speed-index": { numericValue: 3900 },
      "server-response-time": { numericValue: 420 },
    },
    timing: { total: 8200 },
  },
};

const PSI_NO_FIELD = { ...PSI_FULL, loadingExperience: { id: "https://example.com/new", metrics: {} }, originLoadingExperience: {} };

type Call = { url: string; headers: Record<string, string> };

function fakeFetch(body: unknown, calls: Call[] = []): typeof fetchDocument {
  return (async (url: string, opts?: { headers?: Record<string, string> }) => {
    calls.push({ url, headers: opts?.headers ?? {} });
    return { text: JSON.stringify(body), bytes: new Uint8Array(), contentType: "application/json", url, status: 200 };
  }) as typeof fetchDocument;
}

const failing = (message: string) => (async () => {
  throw new Error(message);
}) as unknown as typeof fetchDocument;

describe("runVitals", () => {
  test("field and lab data, key in a header and nowhere else", async () => {
    const calls: Call[] = [];
    const out = await runVitals({ url: "https://example.com/", apiKey: KEY, fetcher: fakeFetch(PSI_FULL, calls) });
    if (!out.ok) throw new Error(out.reason);
    expect(calls).toHaveLength(1);
    const sent = new URL(calls[0].url);
    expect(`${sent.origin}${sent.pathname}`).toBe(PSI_ENDPOINT);
    expect(Object.fromEntries(sent.searchParams)).toEqual({ url: "https://example.com/", strategy: "mobile", category: "PERFORMANCE" });
    expect(calls[0].headers["X-goog-api-key"]).toBe(KEY);
    expect(calls[0].url).not.toContain(KEY);

    const { field, lab } = out.data;
    expect(field.url?.metrics.map((m) => [m.metric, m.p75, m.category])).toEqual([
      ["LCP", 2900, "AVERAGE"],
      ["INP", 180, "FAST"],
      ["CLS", 0.05, "FAST"],
      ["FCP", 1500, "FAST"],
      ["TTFB", 900, "AVERAGE"],
    ]);
    expect(field.origin?.overall).toBe("SLOW");
    expect(lab).toMatchObject({ score: 0.71, tbtMs: 250, cls: 0.012, lighthouseVersion: "12.6.0", analysisMs: 8200 });

    const md = renderVitalsMarkdown(out.data);
    expect(md).toContain("| CLS | 0.05 | good |");
    expect(md).toContain("| LCP | 2900 ms | needs improvement |");
    expect(md).toContain("| Performance score | 71 |");
    expect(md).toContain("| LCP | 3100 ms |");
    expect(md).toContain("INP exists only as field data");
    expect(md + JSON.stringify(out)).not.toContain(KEY);
  });

  test("no field data prints as such; keyless sends no key header", async () => {
    const calls: Call[] = [];
    const out = await runVitals({ url: "https://example.com/new", apiKey: "", strategy: "desktop", fetcher: fakeFetch(PSI_NO_FIELD, calls) });
    if (!out.ok) throw new Error(out.reason);
    expect(calls[0].headers["X-goog-api-key"]).toBeUndefined();
    expect(out.data.field).toEqual({ url: null, origin: null });
    const md = renderVitalsMarkdown(out.data);
    expect(md.match(/No field data in this response\./g)).toHaveLength(2);
    expect(md).toContain("simulated desktop device");
    expect(md).toContain("Called without an API key.");
  });

  test("origin fallback is reported", async () => {
    const body = { ...PSI_FULL, loadingExperience: { ...PSI_FULL.loadingExperience, origin_fallback: true } };
    const out = await runVitals({ url: "https://example.com/", apiKey: KEY, fetcher: fakeFetch(body) });
    if (!out.ok) throw new Error(out.reason);
    expect(out.data.field.url?.originFallback).toBe(true);
    expect(renderVitalsMarkdown(out.data)).toContain("Google fell back to origin data");
  });

  test("PSI errors map to hints, and the key never leaks", async () => {
    const cases: Array<[string, string, RegExp]> = [
      ["HTTP 400: Bad Request", KEY, /could not load the page/],
      ["Anti-Bot protection triggered: HTTP Status 403 (Forbidden / Bot Blocked)", KEY, /refused the key/],
      ["Anti-Bot protection triggered: HTTP Status 429 (Rate Limited)", KEY, /quota exhausted for this key/],
      ["Anti-Bot protection triggered: HTTP Status 429 (Rate Limited)", "", /without a key.*LOOKACRAWLER_PAGESPEED_KEY/],
      [`Request timed out after 60000ms (${KEY})`, KEY, /timed out/],
    ];
    for (const [message, apiKey, hint] of cases) {
      const out = await runVitals({ url: "https://example.com/", apiKey, fetcher: failing(message) });
      expect(out.ok).toBe(false);
      if (out.ok) continue;
      expect(out.reason).toMatch(hint);
      expect(out.reason).not.toContain(KEY);
    }
    const timeout = await runVitals({ url: "https://example.com/", apiKey: KEY, fetcher: failing("Request timed out after 60000ms") });
    expect(timeout).toMatchObject({ ok: false, status: "timeout" });
  });

  test("bad input is refused before any call", async () => {
    const calls: Call[] = [];
    expect(await runVitals({ url: "https://example.com/", strategy: "tablet", fetcher: fakeFetch(PSI_FULL, calls) })).toMatchObject({ ok: false, status: "invalid_input" });
    expect(await runVitals({ url: "http://lead.private-test/", fetcher: fakeFetch(PSI_FULL, calls) })).toMatchObject({ ok: false, status: "blocked_private" });
    expect(calls).toHaveLength(0);
  });

  test("a body that is not JSON is a parse error", async () => {
    const notJson = (async (url: string) => ({ text: "<html>", bytes: new Uint8Array(), contentType: "text/html", url, status: 200 })) as unknown as typeof fetchDocument;
    expect(await runVitals({ url: "https://example.com/", fetcher: notJson })).toMatchObject({ ok: false, status: "parse_error" });
  });
});
