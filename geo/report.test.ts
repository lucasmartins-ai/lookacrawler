import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capturesFromJson, parseBrandConfig, type Capture } from "./capture";
import { extractPage } from "./features";
import type { BotsResult } from "./bots";
import { buildReport, shortUrl, urlsInScope } from "./report";
import type { PageRow } from "./store";

const root = join(import.meta.dir, "..");
const NOW = Date.parse("2026-12-21T00:00:00Z");
const config = parseBrandConfig(JSON.parse(readFileSync(join(root, "examples/geo/acme.json"), "utf8")));
const captures = capturesFromJson(JSON.parse(readFileSync(join(root, "fixtures/geo/captures.json"), "utf8")), "en-GB")!;
const fixture = (name: string, url: string): PageRow => ({
  url,
  fetchedAt: NOW,
  status: "ok",
  page: extractPage(readFileSync(join(root, "fixtures/geo/pages", `${name}.html`), "utf8"), url),
});

const pages = new Map<string, PageRow>([
  ["https://reviews.example/best-tools", fixture("listicle", "https://reviews.example/best-tools")],
  ["https://agencyblog.example/acme-vs-rival", fixture("comparison", "https://agencyblog.example/acme-vs-rival")],
  ["https://rival.example/pricing", fixture("product", "https://rival.example/pricing")],
  ["https://www.reddit.com/r/agency/comments/abc/", { url: "https://www.reddit.com/r/agency/comments/abc/", fetchedAt: NOW, status: "robots", page: null }],
]);

const bots: BotsResult = {
  ok: true,
  origin: "https://acme.example",
  path: "/",
  robots: "applied",
  llmsTxt: false,
  checked: "2026-12-21",
  bots: [
    { token: "OAI-SearchBot", vendor: "OpenAI", role: "search", group: "wildcard", rootAllowed: true, pathAllowed: true },
    { token: "GPTBot", vendor: "OpenAI", role: "training", group: "specific", rootAllowed: false, pathAllowed: false },
  ],
};

function golden(name: string, actual: string) {
  const file = join(root, "fixtures/geo/golden", name);
  if (process.env.GEO_UPDATE_GOLDEN === "1") writeFileSync(file, actual);
  expect(actual).toBe(readFileSync(file, "utf8"));
}

describe("report", () => {
  test("markdown golden: few pages, so rows and no pattern", () => {
    const { markdown } = buildReport({ config, captures, pages, bots, now: NOW });
    golden("acme-small.md", markdown);
  });

  test("data: brand status, queries, domains, placements", () => {
    const { data } = buildReport({ config, captures, pages, bots, now: NOW });
    expect(data.missingPrompts).toEqual(["cheapest client portal for freelancers"]);
    expect(data.brandStatus[0]).toEqual({ prompt: "best project management tool for small agencies", runs: 2, cited: 1, named: 1, brandRetrieved: 1 });
    // "Best ..." and "best ..." are one query; it ran in both captures.
    expect(data.queries.rows[0]).toEqual({ query: "best project management tool small agency 2026", prompts: 1, runs: 2 });
    expect(data.domains.find((d) => d.domain === "reviews.example")).toMatchObject({ kind: "third", seen: 2, cited: 2, namesBrand: false, namesCompetitor: true });
    expect(data.domains.find((d) => d.domain === "reddit.com")).toMatchObject({ cited: 0, namesBrand: null });
    expect(data.placements).toEqual([{ url: "https://reviews.example/best-tools", cited: 2, retrieved: 2, competitors: ["Rival", "Northwind"] }]);
    expect(data.notFetched).toEqual({ not_fetched_yet: 1, robots: 1 });
    expect(data.comparison.enough).toBe(false);
    expect(data.answers).toBeUndefined();
  });

  test("--detail adds answers; --limit cuts tables", () => {
    const { data, markdown } = buildReport({ config, captures, pages, bots: null, now: NOW, detail: true, limit: 1 });
    expect(data.answers).toHaveLength(3);
    expect(markdown).toContain("## Answers");
    expect(markdown).toContain("more rows (raise --limit)");
    expect(markdown).not.toContain("AI crawler access");
  });

  test("ten pages a side: a cited against dropped pattern", () => {
    const third = (i: number, kind: string) => `https://site${i}.example/${kind}`;
    const many: Capture = {
      ...captures[0],
      id: "many",
      cited: Array.from({ length: 10 }, (_, i) => ({ url: third(i, "c"), domain: `site${i}.example`, title: null, snippet: null })),
      retrieved: Array.from({ length: 10 }, (_, i) => ({ url: third(i, "d"), domain: `site${i}.example`, title: null, snippet: null })),
    };
    const rows = new Map<string, PageRow>();
    for (let i = 0; i < 10; i++) {
      rows.set(third(i, "c"), fixture("faq-guide", third(i, "c")));
      rows.set(third(i, "d"), fixture("review", third(i, "d")));
    }
    const { data, markdown } = buildReport({ config, captures: [many], pages: rows, bots: null, now: NOW });
    expect(data.comparison.enough).toBe(true);
    expect(data.comparison.pages).toEqual([]);
    expect(data.comparison.cited).toMatchObject({ pages: 10, formats: { guide: 1 }, withFaq: 1, medianAgeDays: 67, mentionsCompetitor: 0 });
    expect(data.comparison.dropped).toMatchObject({ pages: 10, formats: { review: 1 }, withFaq: 0, medianAgeDays: null, mentionsCompetitor: 1 });
    expect(markdown).toContain("| Formats | guide 100% | review 100% |");
  });
});

test("urlsInScope: cited and retrieved, deduplicated", () => {
  expect(urlsInScope(captures)).toHaveLength(5);
  expect(urlsInScope(captures)).toContain("https://acme.example/features");
});

test("shortUrl keeps tables narrow", () => {
  expect(shortUrl("https://www.reviews.example/")).toBe("reviews.example");
  expect(shortUrl(`https://a.example/${"x".repeat(100)}`)).toHaveLength(80);
});
