import { describe, expect, test } from "bun:test";
import type { FetchedDocument } from "../extractor";
import { parseSitemap, readSitemaps } from "./sitemap";

const urlset = (...locs: string[]) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">${locs
    .map((l) => `<url><loc>${l}</loc><image:image><image:loc>https://cdn.example/i.png</image:loc></image:image></url>`)
    .join("")}</urlset>`;
const index = (...locs: string[]) => `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("")}</sitemapindex>`;

function fakeFetch(files: Record<string, string | number>) {
  const calls: string[] = [];
  const fetcher = async (url: string): Promise<FetchedDocument> => {
    calls.push(url);
    const body = files[url];
    if (body === undefined || typeof body === "number") throw new Error(`HTTP ${body ?? 404}: Not Found`);
    const type = url.endsWith(".txt") ? "text/plain" : "application/xml";
    return { text: body, bytes: Buffer.from(body), contentType: type, url, status: 200, headers: new Headers() };
  };
  return { fetcher, calls };
}

describe("parseSitemap", () => {
  test("urlset: locs only, entities and CDATA decoded, image locs skipped", () => {
    const xml = urlset("https://example.com/a?x=1&amp;y=2", "<![CDATA[ https://example.com/b ]]>");
    expect(parseSitemap(xml, "application/xml")).toEqual({ kind: "urlset", locs: ["https://example.com/a?x=1&y=2", "https://example.com/b"] });
  });

  test("a reference to no code point stays as written; unclosed locs end the scan", () => {
    expect(parseSitemap(urlset("https://example.com/&#1114112;a", "https://example.com/&#x41;"), "application/xml").locs).toEqual([
      "https://example.com/&#1114112;a",
      "https://example.com/A",
    ]);
    const unclosed = `<urlset>${"<loc>https://example.com/x".repeat(20000)}`;
    expect(parseSitemap(unclosed, "application/xml")).toEqual({ kind: "urlset", locs: [] });
  });

  test("sitemapindex, plain-text sitemaps and junk", () => {
    expect(parseSitemap(index("https://example.com/s1.xml"), "text/xml")).toEqual({ kind: "index", locs: ["https://example.com/s1.xml"] });
    expect(parseSitemap("https://example.com/a\n\nhttps://example.com/b\n", "text/plain")).toEqual({
      kind: "urlset",
      locs: ["https://example.com/a", "https://example.com/b"],
    });
    expect(parseSitemap("<html><body>Not found</body></html>", "text/html").kind).toBe("unknown");
  });
});

describe("readSitemaps", () => {
  test("follows an index one level, records failures, gzip and nested indexes", async () => {
    const { fetcher, calls } = fakeFetch({
      "https://example.com/sitemap_index.xml": index(
        "https://example.com/pages.xml",
        "https://example.com/posts.xml",
        "https://example.com/old.xml.gz",
        "https://example.com/nested.xml"
      ),
      "https://example.com/pages.xml": urlset("https://example.com/", "https://example.com/a#top", "https://example.com/a"),
      "https://example.com/posts.xml": 500,
      "https://example.com/nested.xml": index("https://example.com/deep.xml"),
    });
    const out = await readSitemaps(["https://example.com/sitemap_index.xml"], { fetcher });
    expect(out.urls).toEqual([
      { url: "https://example.com/", sitemap: "https://example.com/pages.xml" },
      { url: "https://example.com/a", sitemap: "https://example.com/pages.xml" },
    ]);
    expect(out.files).toEqual([
      { url: "https://example.com/sitemap_index.xml", state: "index", urls: 4 },
      { url: "https://example.com/pages.xml", state: "read", urls: 2 },
      { url: "https://example.com/posts.xml", state: "failed", urls: 0, reason: "HTTP 500: Not Found" },
      { url: "https://example.com/old.xml.gz", state: "gzip", urls: 0 },
      { url: "https://example.com/nested.xml", state: "nested_index", urls: 0 },
    ]);
    expect(calls).not.toContain("https://example.com/old.xml.gz");
    expect(calls).not.toContain("https://example.com/deep.xml");
    expect(out.truncated).toBe(false);
  });

  test("caps files and URLs, and skips files robots.txt disallows", async () => {
    const many = Array.from({ length: 60 }, (_, i) => `https://example.com/s${i}.xml`);
    const files: Record<string, string> = { "https://example.com/index.xml": index(...many) };
    for (const u of many) files[u] = urlset(`${u}/page`);
    const { fetcher } = fakeFetch(files);

    const byFiles = await readSitemaps(["https://example.com/index.xml"], { fetcher, maxFiles: 50, robotsFor: async () => ({ isAllowed: (u: string) => !u.endsWith("/s0.xml") }) });
    expect(byFiles.files.length).toBe(50);
    expect(byFiles.files[1]).toEqual({ url: "https://example.com/s0.xml", state: "robots", urls: 0 });
    expect(byFiles.urls.length).toBe(48);
    expect(byFiles.truncated).toBe(true);

    const byUrls = await readSitemaps(["https://example.com/index.xml"], { fetcher, maxUrls: 10 });
    expect(byUrls.urls.length).toBe(10);
    expect(byUrls.files.length).toBe(11);
    expect(byUrls.truncated).toBe(true);
  });

  test("each file and each redirect hop answers to its own host's robots.txt", async () => {
    const asked: string[] = [];
    const robotsFor = async (url: string) => {
      asked.push(new URL(url).host);
      const host = new URL(url).host;
      return { isAllowed: (u: string) => !(host === "cdn.example" && u.includes("/blocked")) && !u.includes("/private/") };
    };
    const files: Record<string, string> = {
      "https://www.example.com/s.xml": urlset("/a"),
      "https://cdn.example/blocked.xml": urlset("https://example.com/b"),
    };
    const hops: Record<string, string> = {
      "https://example.com/s.xml": "https://www.example.com/s.xml",
      "https://example.com/r.xml": "https://example.com/private/r.xml",
    };
    const fetcher: NonNullable<Parameters<typeof readSitemaps>[1]>["fetcher"] = async (url, opts) => {
      while (hops[url]) {
        const to = hops[url];
        if (opts?.allowRedirect && !opts.allowRedirect(to)) throw new Error(`Redirect to ${to} is disallowed by robots.txt`);
        url = to;
      }
      const body = files[url];
      if (body === undefined) throw new Error("HTTP 404: Not Found");
      return { text: body, bytes: Buffer.from(body), contentType: "application/xml", url, status: 200, headers: new Headers() };
    };
    const out = await readSitemaps(["https://example.com/s.xml", "https://example.com/r.xml", "https://cdn.example/blocked.xml"], { fetcher, robotsFor });
    expect(out.files).toEqual([
      { url: "https://example.com/s.xml", state: "read", urls: 1 },
      { url: "https://example.com/r.xml", state: "robots", urls: 0, reason: "Redirect to https://example.com/private/r.xml is disallowed by robots.txt" },
      { url: "https://cdn.example/blocked.xml", state: "robots", urls: 0 },
    ]);
    // A relative loc resolves against the file it came from, after the redirect.
    expect(out.urls).toEqual([{ url: "https://www.example.com/a", sitemap: "https://example.com/s.xml" }]);
    expect(asked).toEqual(["example.com", "www.example.com", "example.com", "cdn.example"]);
  });
});
