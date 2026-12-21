/**
 * A small site with one of each SEO problem, served in-process. Requests to
 * 127.0.0.1 redirect to localhost, so the start URL crosses origins the way
 * example.com → www.example.com does.
 */

const head = (o: { title?: string; description?: string; canonical?: string; extra?: string; lang?: string }) => `<!doctype html>
<html lang="${o.lang ?? "en"}"><head>
${o.title ? `<title>${o.title}</title>` : ""}
${o.description ? `<meta name="description" content="${o.description}">` : ""}
${o.canonical ? `<link rel="canonical" href="${o.canonical}">` : ""}
${o.extra ?? ""}
</head>`;

const NAV = `<nav><a href="/">Home</a><a href="/about">About</a><a href="/products">Products</a><a href="/pt/">Português</a><a href="/en/">English</a></nav>`;
const DESC = "Widgets for every workshop, made in small batches and shipped within two days of your order.";

export function sitePages(base: string): Record<string, { status?: number; location?: string; type?: string; body?: string; headers?: Record<string, string> }> {
  return {
    "/robots.txt": {
      type: "text/plain",
      body: `User-agent: *\nDisallow: /private\n\nUser-agent: googlebot\nDisallow: /no-google\n\nSitemap: ${base}/sitemap_index.xml\n`,
    },
    "/sitemap_index.xml": {
      type: "application/xml",
      body: `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap><loc>${base}/sitemap-pages.xml</loc></sitemap><sitemap><loc>${base}/sitemap-gone.xml</loc></sitemap></sitemapindex>`,
    },
    "/sitemap-pages.xml": {
      type: "application/xml",
      body: `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${["/", "/about", "/noindexed", "/orphan", "/pt/", "/en/", "/old", "/no-google"]
        .map((p) => `<url><loc>${base}${p}</loc></url>`)
        .join("")}</urlset>`,
    },
    "/": {
      body: `${head({ title: "Acme Widgets | Home of hand-made widgets", description: DESC, canonical: `${base}/`, extra: `<script type="application/ld+json">{"@type":"Organization","name":"Acme"}</script>` })}
<body>${NAV}<h1>Acme Widgets</h1><p>We make widgets.</p>
<a href="/old">Spring sale</a><a href="/chat">Chat</a><a href="/broken">Catalogue</a><a href="/dup-a">Widget A</a><a href="/dup-b">Widget B</a><a href="/private/admin">Admin</a>
<a href="${base.replace("http:", "https:")}/about">About (https)</a>
<footer><a href="/no-google">Press</a></footer></body></html>`,
    },
    "/about": {
      body: `${head({ title: "About Acme Widgets and our small workshop", description: DESC.replace("Widgets", "About us:"), canonical: `${base}/about`, extra: `<script type="application/ld+json">{"@type":"AboutPage",</script><script type="application/ld+json">{"@type":"Organization"}</script>` })}
<body>${NAV}<h1>About</h1><p>Since 1999.</p><a href="/noindexed">Old news</a></body></html>`,
    },
    "/products": {
      body: `${head({ title: "Products from the Acme Widgets workshop", description: DESC, canonical: `${base}/about` })}<body>${NAV}<h1>Products</h1><h1>More products</h1></body></html>`,
    },
    "/old": { status: 301, location: "/older" },
    // Leaves the host (localhost → 127.0.0.1): recorded, never followed.
    "/chat": { status: 301, location: `${base.replace("localhost", "127.0.0.1")}/elsewhere` },
    "/older": { status: 301, location: "/new" },
    "/new": { body: `${head({ title: "The new spring sale page at Acme Widgets", description: DESC, canonical: `${base}/new` })}<body>${NAV}<h1>Sale</h1></body></html>` },
    "/dup-a": { body: `${head({ title: "Duplicate widget title for two pages", description: DESC, canonical: `${base}/dup-a` })}<body>${NAV}<h1>A</h1></body></html>` },
    "/dup-b": { body: `${head({ title: "Duplicate Widget Title for two pages", canonical: `${base}/dup-b` })}<body>${NAV}<h1>B</h1></body></html>` },
    "/noindexed": {
      body: `${head({ title: "An old news page that should stay out", description: DESC, canonical: `${base}/noindexed`, extra: `<meta name="robots" content="noindex">` })}<body>${NAV}<h1>News</h1></body></html>`,
    },
    "/orphan": { body: `${head({ title: "A page that nothing links to at all", description: `${DESC} `.repeat(4).trim(), canonical: `${base}/orphan` })}<body><h1>Orphan</h1></body></html>` },
    "/no-google": { body: `${head({ title: "Press room for journalists and editors", description: DESC, canonical: `${base}/no-google` })}<body>${NAV}<h1>Press</h1></body></html>` },
    "/pt/": {
      body: `${head({
        lang: "pt-BR",
        title: "Acme Widgets em português, feitos à mão",
        description: "Widgets para todas as oficinas, feitos em pequenos lotes e enviados em até dois dias úteis.",
        canonical: `${base}/pt/`,
        extra: `<link rel="alternate" hreflang="pt-BR" href="${base}/pt/"><link rel="alternate" hreflang="en-GB" href="${base}/en/"><link rel="alternate" hreflang="x-default" href="${base}/">`,
      })}<body>${NAV}<h1>Widgets</h1></body></html>`,
    },
    "/en/": {
      body: `${head({
        title: "Acme Widgets in English, made by hand",
        description: DESC,
        canonical: `${base}/en/`,
        extra: `<link rel="alternate" hreflang="en-UK" href="${base}/en/">`,
      })}<body>${NAV}<h1>Widgets</h1></body></html>`,
    },
  };
}

export function serveSite(): { server: ReturnType<typeof Bun.serve>; base: string; start: string } {
  let base = "";
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      if (url.hostname === "127.0.0.1") return new Response(null, { status: 301, headers: { Location: `${base}${url.pathname}${url.search}` } });
      const page = sitePages(base)[url.pathname];
      if (!page) return new Response("<html><body>Not found</body></html>", { status: 404, headers: { "Content-Type": "text/html" } });
      if (page.location) return new Response(null, { status: page.status ?? 301, headers: { Location: page.location } });
      return new Response(page.body, { status: page.status ?? 200, headers: { "Content-Type": page.type ?? "text/html; charset=utf-8", ...page.headers } });
    },
  });
  base = `http://localhost:${server.port}`;
  return { server, base, start: `http://127.0.0.1:${server.port}/` };
}
