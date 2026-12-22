import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { extractContacts } from "./contacts.js";
import { crawlWebsite, mapWebsite } from "./crawler.js";
import { deepEnrichLead } from "./enrichment-bridge.js";
import { extractFast } from "./extractor.js";

// One server, two hostnames: "localhost" plays example.com and redirects every
// page to "127.0.0.1", which plays www.example.com.
let server: ReturnType<typeof Bun.serve>;
let apex: string;
let www: string;
let robotsTxt = "";
const seen: Array<{ host: string; path: string; auth: string | null; cookie: string | null }> = [];
const text = "Texto da página com conteúdo suficiente para o leitor. ".repeat(12);

const article = (title: string, extra = "") =>
  `<!DOCTYPE html><html><head><title>${title}</title></head><body>
    <nav><a href="${www}/menu-1">Menu 1</a><a href="/menu-2">Menu 2</a><a href="/logout">Sair</a></nav>
    <main><article><h1>${title}</h1><p>${text}</p>${extra}</article></main>
    <footer><a href="${www}/contato">Contato</a><a href="mailto:x@site.example">x</a><a href="javascript:void(0)">js</a></footer>
  </body></html>`;
const sitemapindex = (...locs: string[]) =>
  `<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("")}</sitemapindex>`;
const urlset = (...urls: string[]) => `<urlset>${urls.join("")}</urlset>`;

beforeAll(() => {
  process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const { hostname, pathname: path } = new URL(req.url);
      seen.push({ host: hostname, path, auth: req.headers.get("authorization"), cookie: req.headers.get("cookie") });
      const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      const xml = (body: string) => new Response(body, { headers: { "Content-Type": "application/xml" } });
      if (hostname === "localhost") return new Response(null, { status: 301, headers: { Location: `${www}${path}` } });
      if (path === "/robots.txt") return robotsTxt ? new Response(robotsTxt, { headers: { "Content-Type": "text/plain" } }) : new Response("", { status: 404 });
      if (path === "/sitemap.xml") return xml(sitemapindex(`${www}/posts.xml`, `${www}/pages.xml`, `${www}/secret/hidden.xml`));
      if (path === "/posts.xml") return xml(urlset(`<url><loc>${www}/post-1</loc><lastmod>2026-09-01</lastmod></url>`, `<url><loc>${www}/post-2</loc></url>`));
      if (path === "/pages.xml") return xml(urlset(`<url><loc>${www}/page-1</loc></url>`));
      if (path === "/secret/hidden.xml") return xml(urlset(`<url><loc>${www}/from-hidden</loc></url>`));
      if (path === "/") return html(article("Início", `<p>Veja <a href="${www}/artigo">o artigo</a>.</p>`));
      if (path === "/old") return new Response(null, { status: 302, headers: { Location: "/docs/guide/" } });
      if (path === "/docs/guide/") return html(article("Guia", `<p>Leia a <a href="next">próxima página</a>.</p>`));
      if (path === "/contato") return html(`<html><body><p>Fale com vendas@site.example</p></body></html>`);
      if (path === "/spa") {
        return html(`<html><body><main><h1>App</h1><p>${text}</p></main><nav id="n"></nav>
          <script>document.getElementById("n").innerHTML = '<a href="/rendered">Rendered</a>'</script></body></html>`);
      }
      if (/^\/(menu-[12]|artigo|rendered|logout)$/.test(path)) return html(`<html><body><main><h1>${path}</h1><p>${text}</p></main></body></html>`);
      return new Response("Not Found", { status: 404 });
    },
  });
  apex = `http://localhost:${server.port}`;
  www = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
  delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
});

afterEach(() => {
  robotsTxt = "";
  seen.length = 0;
});

const hits = (path: string) => seen.filter((r) => r.host === "127.0.0.1" && r.path === path).length;

describe("a start URL that redirects to another host", () => {
  test("crawl covers the host that answered, without the caller's credentials", async () => {
    const r = await crawlWebsite({
      startUrl: `${apex}/`,
      maxDepth: 1,
      maxPages: 10,
      headers: { Authorization: "Bearer secret" },
      cookies: { sid: "secret" },
    });
    expect(r.startUrl).toBe(`${apex}/`);
    expect(r.finalUrl).toBe(`${www}/`);
    expect(r.pages.map((p) => p.url).sort()).toEqual([`${www}/`, `${www}/artigo`, `${www}/contato`, `${www}/menu-1`, `${www}/menu-2`]);
    expect(hits("/")).toBe(1); // the page already fetched is reused
    expect(seen.some((q) => q.host === "localhost" && q.auth === "Bearer secret")).toBe(true);
    for (const q of seen.filter((q) => q.host === "127.0.0.1")) expect([q.path, q.auth, q.cookie]).toEqual([q.path, null, null]);
  });

  test("crawl obeys the robots.txt of the host that answered, even with ignoreRobots for the other one", async () => {
    robotsTxt = "User-agent: *\nDisallow: /menu-1\n";
    const r = await crawlWebsite({ startUrl: `${apex}/`, maxDepth: 1, maxPages: 10, ignoreRobots: true });
    expect(r.robots).toBe("applied");
    expect(r.skippedByRobots).toEqual([`${www}/menu-1`]);
    expect(hits("/menu-1")).toBe(0);
  });

  test("finalUrl is absent when the host does not change", async () => {
    const r = await crawlWebsite({ startUrl: `${www}/old`, maxDepth: 0, maxPages: 1 });
    expect(r.pages[0].error).toBeUndefined();
    expect("finalUrl" in r).toBe(false);
  });

  test("map lists the pages of the host that answered", async () => {
    const r = await mapWebsite({ url: `${apex}/` });
    expect(r.host).toBe("127.0.0.1");
    expect(r.urls.map((u) => u.url)).toContain(`${www}/post-1`);
    expect(r.urls.map((u) => u.url)).toContain(`${www}/menu-1`);
  });

  test("contacts reads the contact page of the host that answered", async () => {
    const r = await extractContacts({ url: `${apex}/`, headers: { Authorization: "Bearer secret" }, cookies: { sid: "secret" } });
    expect(r.url).toBe(`${apex}/`);
    expect(r.emails).toContain("vendas@site.example");
    for (const q of seen.filter((q) => q.host === "127.0.0.1")) expect([q.path, q.auth, q.cookie]).toEqual([q.path, null, null]);
  });

  test("enrich finds the same contact page from the home it already fetched", async () => {
    const r = await deepEnrichLead({ title: "Site", web_site: `${apex}/` }, {}, async () => null);
    expect(r.emails).toContain("vendas@site.example");
  });

  test("relative links in the Markdown resolve against the final URL", async () => {
    expect(await extractFast({ url: `${www}/old`, maxRetries: 1 })).toContain(`${www}/docs/guide/next`);
  });
});

describe("crawl links", () => {
  test("menu and footer links are followed after the content links, sign-out links are not", async () => {
    const r = await crawlWebsite({ startUrl: `${www}/`, maxDepth: 1, maxPages: 10, concurrency: 1 });
    expect(r.pages.map((p) => p.url)).toEqual([`${www}/`, `${www}/artigo`, `${www}/menu-1`, `${www}/menu-2`, `${www}/contato`]);
    expect(hits("/")).toBe(1);
    expect(hits("/logout")).toBe(0);
  });

  test("linkFormat strip still finds the links, without fetching the page twice", async () => {
    const r = await crawlWebsite({ startUrl: `${www}/`, maxDepth: 1, maxPages: 10, linkFormat: "strip" });
    expect(r.pages).toHaveLength(5);
    expect(hits("/")).toBe(1);
  });

  test("deep mode follows links that only exist after rendering", async () => {
    const r = await crawlWebsite({ startUrl: `${www}/spa`, maxDepth: 1, maxPages: 3, mode: "deep" });
    expect(r.pages.map((p) => p.url)).toEqual([`${www}/spa`, `${www}/rendered`]);
  });
});

describe("map and sitemap indexes", () => {
  test("the pages of each child sitemap are listed, the .xml files are not", async () => {
    robotsTxt = "User-agent: *\nDisallow: /secret/\n";
    const r = await mapWebsite({ url: `${www}/` });
    const fromSitemap = r.urls.filter((u) => u.source === "sitemap");
    expect(fromSitemap.map((u) => u.url).sort()).toEqual([`${www}/page-1`, `${www}/post-1`, `${www}/post-2`]);
    expect(fromSitemap.find((u) => u.url.endsWith("/post-1"))?.lastmod).toBe("2026-09-01");
    expect(fromSitemap.find((u) => u.url.endsWith("/post-2"))?.lastmod).toBeUndefined();
    expect(r.urls.some((u) => u.url.endsWith(".xml"))).toBe(false);
    expect(hits("/secret/hidden.xml")).toBe(0);
  });

  test("a child sitemap on another host is read only where that host's robots.txt allows it", async () => {
    const requested: string[] = [];
    const xml = (body: string) => new Response(body, { headers: { "Content-Type": "application/xml" } });
    const site: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      fetch(req) {
        const { hostname, pathname } = new URL(req.url);
        requested.push(`${hostname}${pathname}`);
        if (hostname === "localhost") {
          if (pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /private/\n");
          return xml(urlset(`<url><loc>http://127.0.0.1:${site.port}/from${pathname}</loc></url>`));
        }
        if (pathname === "/sitemap.xml") return xml(sitemapindex(`http://localhost:${site.port}/open.xml`, `http://localhost:${site.port}/private/a.xml`));
        return new Response("Not Found", { status: 404 });
      },
    });
    try {
      const r = await mapWebsite({ url: `http://127.0.0.1:${site.port}/` });
      expect(r.urls.map((u) => new URL(u.url).pathname)).toEqual(["/from/open.xml"]);
      expect(requested).toContain("localhost/robots.txt");
      expect(requested).not.toContain("localhost/private/a.xml");
    } finally {
      site.stop(true);
    }
  });

  test("a huge <base href> is not copied into every link", async () => {
    const site = Bun.serve({
      port: 0,
      fetch(req) {
        const { pathname, origin } = new URL(req.url);
        if (pathname !== "/") return new Response("Not Found", { status: 404 });
        const links = Array.from({ length: 50 }, (_, i) => `<a href="p${i}">p</a>`).join("");
        return new Response(`<html><head><base href="/${"x".repeat(5000)}/"></head><body>${links}<a href="${origin}/ok">ok</a></body></html>`, {
          headers: { "Content-Type": "text/html" },
        });
      },
    });
    try {
      const r = await mapWebsite({ url: `http://127.0.0.1:${site.port}/` });
      expect(r.urls.map((u) => new URL(u.url).pathname)).toEqual(["/ok"]);
    } finally {
      site.stop(true);
    }
  });
});
