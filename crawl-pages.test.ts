import { describe, expect, test } from "bun:test";
import { crawlPages, type CrawlTarget } from "./crawler";
import type { Robots } from "./robots";

// A site as a link graph; the visitor never touches the network.
const SITE: Record<string, string[]> = {
  "https://example.com/": ["/a", "/b", "https://other.example/x"],
  "https://example.com/a": ["/c", "/"],
  "https://example.com/b": ["/private"],
  "https://example.com/c": ["/d"],
  "https://example.com/d": [],
  "https://example.com/orphan": ["/hidden"],
};

const allowAll: Robots = { state: "none", sitemaps: [], isAllowed: () => true };
const noPrivate: Robots = { state: "applied", sitemaps: [], isAllowed: (u) => !u.includes("/private") };

function visitor(seen: CrawlTarget[]) {
  return async (target: CrawlTarget) => {
    seen.push(target);
    if (target.url.endsWith("/boom")) throw new Error("boom");
    return { page: { url: target.url, depth: target.depth }, links: SITE[target.url] ?? [] };
  };
}
const fail = (target: CrawlTarget, err: unknown) => ({ url: target.url, depth: target.depth, error: String(err) });

describe("crawlPages", () => {
  test("breadth-first on the start host, robots skips recorded, depth respected", async () => {
    const seen: CrawlTarget[] = [];
    const out = await crawlPages({ startUrl: "https://example.com/", maxDepth: 2, maxPages: 50, concurrency: 1, robots: noPrivate }, visitor(seen), fail);
    expect(out.results.map((p) => p.url)).toEqual([
      "https://example.com/",
      "https://example.com/a",
      "https://example.com/b",
      "https://example.com/c",
    ]);
    expect(out.skippedByRobots).toEqual(["https://example.com/private"]);
    expect(out.budgetHit).toBe(false);
    expect(out.robots).toBe("applied");
  });

  test("tail URLs run after the link crawl, unfollowed and deduplicated", async () => {
    const seen: CrawlTarget[] = [];
    const out = await crawlPages(
      {
        startUrl: "https://example.com/",
        maxDepth: 1,
        maxPages: 50,
        concurrency: 2,
        robots: allowAll,
        tail: ["https://example.com/a", "https://example.com/orphan#top", "https://other.example/y", "not a url"],
      },
      visitor(seen),
      fail
    );
    const urls = out.results.map((p) => p.url);
    expect(urls.slice(0, 3).sort()).toEqual(["https://example.com/", "https://example.com/a", "https://example.com/b"]);
    expect(urls.slice(3)).toEqual(["https://example.com/orphan"]);
    // /orphan links to /hidden, which is not followed.
    expect(urls).not.toContain("https://example.com/hidden");
  });

  test("the budget stops the crawl and says so", async () => {
    const out = await crawlPages(
      { startUrl: "https://example.com/", maxDepth: 5, maxPages: 2, concurrency: 1, robots: allowAll, tail: ["https://example.com/orphan"] },
      visitor([]),
      fail
    );
    expect(out.results.length).toBe(2);
    expect(out.budgetHit).toBe(true);
  });

  test("a thrown visit becomes a record; a final URL is not fetched twice", async () => {
    const seen: CrawlTarget[] = [];
    const out = await crawlPages(
      { startUrl: "https://example.com/", maxDepth: 2, maxPages: 50, concurrency: 1, robots: allowAll },
      async (target) => {
        seen.push(target);
        if (target.url === "https://example.com/") return { page: { url: target.url, depth: 0 }, links: ["/old", "/boom"] };
        if (target.url.endsWith("/old")) return { page: { url: target.url, depth: 1 }, links: ["/new"], finalUrl: "https://example.com/new" };
        if (target.url.endsWith("/boom")) throw new Error("boom");
        return { page: { url: target.url, depth: target.depth }, links: [] };
      },
      fail
    );
    expect(seen.map((t) => t.url)).not.toContain("https://example.com/new");
    expect(out.results.find((p) => p.url.endsWith("/boom"))).toMatchObject({ error: "Error: boom" });
  });

  test("credentials go only to the start origin", async () => {
    const seen: CrawlTarget[] = [];
    await crawlPages(
      {
        startUrl: "https://example.com/",
        maxDepth: 1,
        maxPages: 50,
        concurrency: 1,
        robots: allowAll,
        headers: { Authorization: "x" },
        tail: ["http://example.com/d"],
      },
      visitor(seen),
      fail
    );
    expect(seen.find((t) => t.url === "https://example.com/a")?.headers).toEqual({ Authorization: "x" });
    expect(seen.find((t) => t.url === "http://example.com/d")?.headers).toBeUndefined();
  });

  test("wantLinks is false past maxDepth and for tail URLs", async () => {
    const wants: Array<[string, boolean]> = [];
    await crawlPages(
      { startUrl: "https://example.com/", maxDepth: 1, maxPages: 50, concurrency: 1, robots: allowAll, tail: ["https://example.com/orphan"] },
      async (target) => {
        wants.push([target.url, target.wantLinks()]);
        return { page: { url: target.url, depth: target.depth }, links: SITE[target.url] ?? [] };
      },
      fail
    );
    expect(wants).toEqual([
      ["https://example.com/", true],
      ["https://example.com/a", false],
      ["https://example.com/b", false],
      ["https://example.com/orphan", false],
    ]);
  });
});
