import { describe, expect, test } from "bun:test";
import { runChecks, type AuditPage, type CheckInput, type Section } from "./checks";
import { emptyPage } from "./page";
import type { SitemapRead } from "./sitemap";

const O = "https://www.example.com";
const u = (path: string) => `${O}${path}`;
const GOOD_DESC = "A description long enough to sit inside the recommended range for search snippets.";

function page(path: string, over: Partial<AuditPage> = {}): AuditPage {
  const url = path.startsWith("http") ? path : u(path);
  return {
    ...emptyPage(url, url, 200, []),
    html: true,
    title: `Page ${path} title that is long enough`,
    description: GOOD_DESC,
    canonicals: [url],
    h1: 1,
    jsonLd: 1,
    schemaTypes: ["WebPage"],
    source: "link",
    ...over,
  };
}

const sitemaps = (paths: string[]): SitemapRead => ({
  files: [{ url: u("/sitemap.xml"), state: "read", urls: paths.length }],
  urls: paths.map((p) => ({ url: u(p), sitemap: u("/sitemap.xml") })),
  truncated: false,
});

function run(pages: AuditPage[], over: Partial<CheckInput> = {}): Record<string, Section> {
  const sections = runChecks({
    origin: O,
    startUrl: u("/"),
    pages,
    verified: [],
    sitemaps: sitemaps([]),
    googlebotBlocked: [],
    budgetHit: false,
    ...over,
  });
  return Object.fromEntries(sections.map((s) => [s.key, s]));
}

const rows = (s: Section, i = 0) => s.tables[i].rows;

describe("runChecks", () => {
  test("twelve sections in the spec's order", () => {
    expect(Object.keys(run([page("/")]))).toEqual([
      "status", "redirects", "title", "description", "h1", "canonical", "indexability", "hreflang", "links", "orphans", "coverage", "schema",
    ]);
  });

  test("status codes and where a failing page is linked from", () => {
    const s = run([page("/", { links: [u("/gone")] }), { ...emptyPage(u("/gone"), u("/gone"), 404, []), source: "link" }]).status;
    expect(s.failing).toBe(1);
    expect(rows(s, 1)).toEqual([[u("/gone"), "404", u("/")]]);
  });

  test("redirect chains count internal links through to the redirect", () => {
    const hops = [{ url: u("/old"), status: 301 }, { url: u("/older"), status: 302 }];
    const s = run([page("/", { links: [u("/old")] }), page("/new", { url: u("/old"), redirects: hops })]).redirects;
    expect(s.summary).toContain("1 with 2 or more hops");
    expect(rows(s)).toEqual([[u("/old"), "301 → 302", u("/new"), "200", "1"]]);
  });

  test("duplicate and missing titles count only indexable pages", () => {
    const pages = [
      page("/a", { title: "Same Title For Two Pages Here" }),
      page("/b", { title: "same  title for two pages here" }),
      page("/c", { title: null }),
      page("/d", { title: "Same Title For Two Pages Here", noindex: true }),
    ];
    const s = run(pages).title;
    expect(s.failing).toBe(3);
    expect(rows(s)).toEqual([[u("/c"), "missing", ""]]);
    expect(rows(s, 1)).toEqual([["Same Title For Two Pages Here", "2", u("/a"), u("/b")]]);
  });

  test("canonicals: missing, conflicting, and a target that is not 200", () => {
    const pages = [
      page("/a", { canonicals: [] }),
      page("/b", { canonicals: [u("/x"), u("/y")] }),
      page("/c", { canonicals: [u("/gone")] }),
      { ...emptyPage(u("/gone"), u("/gone"), 404, []), source: "verify" as const },
      page("/n", { canonicals: [], noindex: true }),
    ];
    const s = run(pages).canonical;
    expect(rows(s)).toEqual([
      [u("/a"), "missing", "", ""],
      [u("/b"), "2 canonicals disagree", u("/x"), ""],
      [u("/c"), "points elsewhere", u("/gone"), "status 404"],
    ]);
    expect(s.failing).toBe(3);
  });

  test("hreflang: missing return link, UK region, unfetched target, x-default", () => {
    const pt = page("/pt/", {
      hreflang: [
        { code: "pt-BR", href: u("/pt/") },
        { code: "en-UK", href: u("/en/") },
        { code: "x-default", href: u("/pt/") },
        { code: "es", href: u("/es/") },
      ],
    });
    const en = page("/en/", { hreflang: [{ code: "en-GB", href: u("/en/") }] });
    const s = run([pt, en]).hreflang;
    expect(rows(s, 1)).toEqual([
      [u("/pt/"), "UK is not a region code (use GB)", "en-UK", u("/en/")],
      [u("/pt/"), "no return link", "en-UK", u("/en/")],
    ]);
    expect(s.notes).toEqual(["x-default on 1 of 2 pages with hreflang.", "1 hreflang target not checked (not fetched in this run)."]);
    expect(rows(s, 0).map((r) => r[0])).toEqual(["en-gb", "en-uk", "es", "pt-br", "x-default"]);
  });

  test("broken links, host variants and inbound counts", () => {
    const pages = [
      page("/", { links: [u("/a"), u("/b"), u("/404")], variantLinks: ["https://example.com/a"] }),
      page("/a", { links: [u("/b")] }),
      page("/b", { links: [] }),
      { ...emptyPage(u("/404"), u("/404"), 404, []), source: "link" as const },
    ];
    const s = run(pages).links;
    expect(rows(s)).toEqual([[u("/a"), "1"], [u("/b"), "2"]]);
    expect(rows(s, 1)).toEqual([[u("/404"), "404", u("/"), "1"]]);
    expect(rows(s, 2)).toEqual([["https://example.com/a", "1", u("/")]]);
  });

  test("orphans say what was checked when the budget ran out", () => {
    const pages = [page("/", { links: [u("/a")] }), page("/a"), page("/lost", { source: "sitemap" })];
    const full = run(pages, { sitemaps: sitemaps(["/", "/a", "/lost", "/never"]) }).orphans;
    expect(rows(full)).toEqual([[u("/lost"), "200"], [u("/never"), "not checked"]]);
    expect(full.summary).toBe("2 sitemap URLs with no inbound link");
    const cut = run(pages, { sitemaps: sitemaps(["/lost"]), budgetHit: true }).orphans;
    expect(cut.summary).toBe("1 sitemap URL with no link found from the 3 crawled pages");
  });

  test("coverage: indexable pages missing from sitemaps, listed URLs that redirect or are noindex", () => {
    const pages = [
      page("/", { links: [] }),
      page("/a"),
      page("/new", { url: u("/old"), redirects: [{ url: u("/old"), status: 301 }] }),
      page("/n", { noindex: true }),
    ];
    const s = run(pages, { sitemaps: sitemaps(["/", "/old", "/n", "/far"]) }).coverage;
    // /new was reached as /old, which the sitemap lists: reported once, as a redirect.
    expect(rows(s, 1)).toEqual([[u("/a")]]);
    expect(rows(s, 2)).toEqual([[u("/old"), "redirects", u("/new")], [u("/n"), "noindex", ""]]);
    expect(s.notes).toEqual(["1 sitemap URL not checked (past the page budget)."]);
  });

  test("no sitemap: orphans and coverage are not checked", () => {
    const out = run([page("/")], { sitemaps: { files: [{ url: u("/sitemap.xml"), state: "failed", urls: 0, reason: "HTTP 404: Not Found" }], urls: [], truncated: false } });
    expect(out.orphans.summary).toBe("no sitemap read; orphans not checked");
    expect(out.coverage.summary).toBe("no sitemap read");
  });

  test("structured data types and broken blocks", () => {
    const s = run([page("/", { schemaTypes: ["Organization", "WebSite"] }), page("/a", { jsonLd: 0, schemaTypes: [] }), page("/b", { jsonLdErrors: 1 })]).schema;
    expect(rows(s)).toEqual([["WebPage", "1"], ["Organization", "1"], ["WebSite", "1"]].sort((a, b) => a[0].localeCompare(b[0])));
    expect(rows(s, 1)).toEqual([[u("/b"), "1"]]);
    expect(rows(s, 2)).toEqual([[u("/a")]]);
  });
});
