import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serveSite } from "../fixtures/seo/site";
import { runSeoAudit } from "./audit";
import { renderAuditMarkdown, type AuditReport } from "./report";

// Regenerate on purpose only: SEO_UPDATE_GOLDEN=1 bun test seo/audit.test.ts
const GOLDEN = join(import.meta.dir, "..", "fixtures", "seo", "report.md");

describe("runSeoAudit on the fixture site", () => {
  let site: ReturnType<typeof serveSite>;
  let report: AuditReport;
  const section = (key: string) => report.sections.find((s) => s.key === key)!;
  const rows = (key: string, i = 0) => section(key).tables[i].rows;

  beforeAll(async () => {
    process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
    site = serveSite();
    const out = await runSeoAudit({ url: site.start, clock: (() => { let t = 0; return () => (t += 1500); })() });
    if (!out.ok) throw new Error(`audit failed: ${out.status} ${out.reason}`);
    report = out.data;
  });

  afterAll(() => {
    delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
    site.server.stop(true);
  });

  test("the start redirect crosses origins and the crawl stays on the final host", () => {
    expect(report.scope.startRedirects).toEqual([{ url: site.start, status: 301 }]);
    expect(report.scope.finalUrl).toBe(`${site.base}/`);
    expect(report.scope.robots).toBe("applied");
    expect(report.scope.budgetHit).toBe(false);
  });

  test("redirect chain, linked 404 and robots-disallowed link", () => {
    expect(rows("redirects")).toEqual([
      [`${site.base}/old`, "301 → 301", `${site.base}/new`, "200", "1"],
      [`${site.base}/chat`, "301", `${site.start.replace(/\/$/, "")}/elsewhere`, "other host, not followed", "1"],
    ]);
    expect(section("status").summary).toBe("1 page of 13 did not return 200 (1 more redirected to another host, not followed)");
    expect(rows("status", 1)).toContainEqual([`${site.base}/broken`, "404", `${site.base}/`]);
    expect(rows("links", 1)).toEqual([[`${site.base}/broken`, "404", `${site.base}/`, "1"]]);
    const fetched = report.sections.flatMap((s) => s.tables.flatMap((t) => t.rows.flat()));
    expect(fetched.some((c) => c.includes("/private"))).toBe(false);
  });

  test("titles, descriptions and H1", () => {
    expect(rows("title", 1)).toEqual([["Duplicate widget title for two pages", "2", `${site.base}/dup-a`, `${site.base}/dup-b`]]);
    expect(rows("description")).toContainEqual([`${site.base}/dup-b`, "missing", ""]);
    // Measured on the whole text (371 characters), shown clipped.
    expect(rows("description")).toContainEqual([`${site.base}/orphan`, "length 371 (aim for 70-165)", expect.stringMatching(/…$/)]);
    // /products canonicalises to /about, so it is not indexable and its two H1s are not counted.
    expect(rows("h1")).toEqual([]);
  });

  test("canonical pointing elsewhere, noindex in a sitemap, Googlebot block", () => {
    expect(rows("canonical")).toEqual([[`${site.base}/products`, "points elsewhere", `${site.base}/about`, "ok"]]);
    expect(rows("indexability")).toEqual([[`${site.base}/noindexed`, "yes"]]);
    expect(rows("indexability", 1)).toEqual([[`${site.base}/no-google`]]);
  });

  test("hreflang: missing return link and en-UK", () => {
    expect(rows("hreflang", 1)).toEqual([
      [`${site.base}/pt/`, "no return link", "en-GB", `${site.base}/en/`],
      // The x-default page (home) names no alternates, so it does not link back either.
      [`${site.base}/pt/`, "no return link", "x-default", `${site.base}/`],
      [`${site.base}/en/`, "UK is not a region code (use GB)", "en-UK", `${site.base}/en/`],
    ]);
  });

  test("host variant link, orphan, sitemap coverage, broken JSON-LD", () => {
    expect(rows("links", 2)).toEqual([[`${site.base.replace("http:", "https:")}/about`, "1", `${site.base}/`]]);
    expect(rows("orphans")).toEqual([[`${site.base}/orphan`, "200"]]);
    expect(rows("coverage")).toContainEqual([`${site.base}/sitemap-gone.xml`, "failed: HTTP 404: Not Found", "0"]);
    expect(rows("coverage", 2)).toEqual([
      [`${site.base}/noindexed`, "noindex", ""],
      [`${site.base}/old`, "redirects", `${site.base}/new`],
    ]);
    expect(rows("schema", 1)).toEqual([[`${site.base}/about`, "1"]]);
  });

  test("the Markdown report matches the golden file", () => {
    const md = renderAuditMarkdown(report).replaceAll(String(site.server.port), "PORT");
    if (process.env.SEO_UPDATE_GOLDEN === "1") writeFileSync(GOLDEN, md);
    expect(md).toBe(readFileSync(GOLDEN, "utf8"));
  });
});

describe("runSeoAudit start and robots edge cases", () => {
  const serve = (routes: Record<string, { status?: number; location?: string; body?: string }>) =>
    Bun.serve({
      port: 0,
      fetch(req) {
        const r = routes[new URL(req.url).pathname] ?? { status: 404, body: "<html></html>" };
        return new Response(r.location ? null : r.body ?? "", { status: r.status ?? 200, headers: { "Content-Type": "text/html", ...(r.location ? { Location: r.location } : {}) } });
      },
    });

  test("a start URL that redirects to a 404 resolves to the 404", async () => {
    process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
    const server = serve({ "/old": { status: 301, location: "/missing" } });
    try {
      const out = await runSeoAudit({ url: `http://localhost:${server.port}/old` });
      if (!out.ok) throw new Error(out.reason);
      expect(out.data.scope.finalUrl).toBe(`http://localhost:${server.port}/missing`);
    } finally {
      delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
      server.stop(true);
    }
  });

  test("--ignore-robots covers the start host only, not the host it redirects to", async () => {
    process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
    const site = serveSite();
    try {
      // site.start is 127.0.0.1, which redirects to localhost: another host, so its robots.txt applies.
      const out = await runSeoAudit({ url: site.start, ignoreRobots: true });
      if (!out.ok) throw new Error(out.reason);
      expect(out.data.scope.finalUrl).toBe(`${site.base}/`);
      expect(out.data.scope.robots).toBe("applied");
      const cells = out.data.sections.flatMap((s) => s.tables.flatMap((t) => t.rows.flat()));
      expect(cells.some((c) => c.includes("/private"))).toBe(false);
    } finally {
      delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
      site.server.stop(true);
    }
  });

  test("--ignore-robots still reads the Sitemap: lines", async () => {
    process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
    const site = serveSite();
    try {
      const out = await runSeoAudit({ url: `${site.base}/`, ignoreRobots: true, maxPages: 5 });
      if (!out.ok) throw new Error(out.reason);
      expect(out.data.scope.robots).toBe("ignored");
      // sitemap_index.xml from robots.txt and its two children, not the /sitemap.xml fallback.
      expect(out.data.scope.sitemapFiles).toBe(3);
    } finally {
      delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
      site.server.stop(true);
    }
  });
});

describe("runSeoAudit refusals", () => {
  test("a private host is refused before any crawl", async () => {
    const out = await runSeoAudit({ url: "http://lead.private-test/" });
    expect(out).toMatchObject({ ok: false, status: "blocked_private" });
  });

  test("robots.txt that disallows the start URL", async () => {
    process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
    const server = Bun.serve({ port: 0, fetch: (req) => new Response(new URL(req.url).pathname === "/robots.txt" ? "User-agent: *\nDisallow: /\n" : "<html></html>", { headers: { "Content-Type": "text/plain" } }) });
    try {
      const out = await runSeoAudit({ url: `http://localhost:${server.port}/` });
      expect(out).toMatchObject({ ok: false, status: "robots" });
    } finally {
      delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
      server.stop(true);
    }
  });
});
