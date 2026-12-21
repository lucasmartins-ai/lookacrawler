import { describe, expect, test } from "bun:test";
import { parseLightDocument } from "../extractor";
import { DESCRIPTION_CAP, normalizeUrl, pageFromHtml, readHead, statusFromError, visitPage, xRobotsNoindex } from "./page";

const ORIGIN = "https://www.example.com";

const PAGE = `<!doctype html>
<html lang="pt-BR">
<head>
  <title>  Clínica   Exemplo | Implantes  </title>
  <meta name="Description" content="  Implantes dentários em São Paulo com avaliação gratuita.  ">
  <meta name="robots" content="index, follow">
  <meta name="viewport" content="width=device-width">
  <meta property="og:title" content="Clínica Exemplo">
  <link rel="canonical" href="/servicos/">
  <link rel="alternate" hreflang="pt-BR" href="https://www.example.com/servicos/">
  <link rel="alternate" hreflang="en-GB" href="https://www.example.com/en/services/">
  <link rel="alternate" hreflang="x-default" href="/">
  <script type="application/ld+json">{"@type":"Dentist","name":"Exemplo"}</script>
  <script type="application/ld+json">{"@type": broken</script>
</head>
<body>
  <nav><a href="/">Início</a><a href="/servicos/">Serviços</a><a href="http://www.example.com/contato">Contato</a></nav>
  <h1>Implantes</h1>
  <main><p>Texto do corpo com algumas palavras.</p><a href="/servicos/#precos">Preços</a><a href="https://other.example/x">Fora</a></main>
  <footer><a href="https://example.com/blog">Blog</a><a href="/sobre">Sobre</a><a href="mailto:a@b.c">Mail</a></footer>
  <svg><title>icon</title></svg>
</body>
</html>`;

describe("normalizeUrl", () => {
  test("drops the fragment and default port, lowercases scheme and host, keeps path and query", () => {
    expect(normalizeUrl("HTTPS://WWW.Example.com:443/A/b?Q=1#x")).toBe("https://www.example.com/A/b?Q=1");
    expect(normalizeUrl("https://example.com")).toBe("https://example.com/");
    expect(normalizeUrl("../c", "https://example.com/a/b/")).toBe("https://example.com/a/c");
    expect(normalizeUrl("mailto:a@b.c")).toBeNull();
    expect(normalizeUrl("http://[bad")).toBeNull();
  });
});

describe("readHead", () => {
  test("reads head fields without collapsing the raw description", () => {
    const head = readHead(parseLightDocument(PAGE, `${ORIGIN}/servicos/`));
    expect(head.title).toBe("Clínica Exemplo | Implantes");
    expect(head.description).toBe("Implantes dentários em São Paulo com avaliação gratuita.");
    expect(head.ogTitle).toBe("Clínica Exemplo");
    expect(head.canonicals).toEqual(["https://www.example.com/servicos/"]);
    expect(head.hreflang).toEqual([
      { code: "pt-BR", href: "https://www.example.com/servicos/" },
      { code: "en-GB", href: "https://www.example.com/en/services/" },
      { code: "x-default", href: "https://www.example.com/" },
    ]);
    expect(head.lang).toBe("pt-BR");
    expect(head.viewport).toBe(true);
    expect(head.noindex).toBe(false);
    expect(head.jsonLd).toBe(2);
    expect(head.jsonLdErrors).toBe(1);
  });

  test("meta robots noindex or none, also for googlebot", () => {
    const doc = (meta: string) => readHead(parseLightDocument(`<head>${meta}</head>`, ORIGIN));
    expect(doc('<meta name="robots" content="NOINDEX, follow">').noindex).toBe(true);
    expect(doc('<meta name="googlebot" content="none">').noindex).toBe(true);
    expect(doc('<meta name="bingbot" content="noindex">').noindex).toBe(false);
  });
});

describe("xRobotsNoindex", () => {
  test("honours bare and googlebot directives, skips other agents", () => {
    expect(xRobotsNoindex("noindex")).toBe(true);
    expect(xRobotsNoindex("googlebot: noindex, nofollow")).toBe(true);
    expect(xRobotsNoindex("otherbot: noindex, nofollow")).toBe(false);
    expect(xRobotsNoindex("unavailable_after: 25 Jun 2030 15:00:00 PST")).toBe(false);
    expect(xRobotsNoindex("otherbot: nofollow, googlebot: none")).toBe(true);
    expect(xRobotsNoindex(null)).toBe(false);
  });
});

describe("pageFromHtml", () => {
  test("counts links in nav and footer, splits internal, host-variant and external", () => {
    const page = pageFromHtml(PAGE, {
      url: `${ORIGIN}/servicos`,
      finalUrl: `${ORIGIN}/servicos/`,
      status: 200,
      redirects: [{ url: `${ORIGIN}/servicos`, status: 301 }],
      headers: new Headers({ "content-type": "text/html" }),
      origin: ORIGIN,
    });
    expect(page.links).toEqual([`${ORIGIN}/`, `${ORIGIN}/servicos/`, `${ORIGIN}/sobre`]);
    expect(page.variantLinks).toEqual(["http://www.example.com/contato", "https://example.com/blog"]);
    expect(page.externalLinks).toBe(1);
    expect(page.title).toBe("Clínica Exemplo | Implantes");
    expect(page.h1).toBe(1);
    expect(page.schemaTypes).toEqual(["Dentist"]);
    expect(page.words).toBeGreaterThan(3);
    expect(page.redirects).toEqual([{ url: `${ORIGIN}/servicos`, status: 301 }]);
    expect(page.html).toBe(true);
  });

  test("X-Robots-Tag noindex and a capped, collapsed description", () => {
    const long = "palavra ".repeat(200);
    const page = pageFromHtml(`<head><meta name="description" content="${long}"></head>`, {
      url: `${ORIGIN}/a`,
      finalUrl: `${ORIGIN}/a`,
      status: 200,
      redirects: [],
      headers: new Headers({ "x-robots-tag": "noindex" }),
      origin: ORIGIN,
    });
    expect(page.noindex).toBe(true);
    expect(page.description?.length).toBe(DESCRIPTION_CAP);
    expect(page.description).not.toContain("  ");
  });
});

describe("statusFromError", () => {
  test("maps fetch errors to a status", () => {
    expect(statusFromError(new Error("HTTP 404: Not Found"), 0)).toBe(404);
    expect(statusFromError(new Error("Anti-Bot protection triggered: HTTP Status 503 (Service Unavailable)"), 0)).toBe(503);
    expect(statusFromError(new Error("Anti-Bot protection triggered: challenge page"), 0)).toBe("blocked");
    expect(statusFromError(new Error("Request timed out after 15000ms"), 0)).toBe("timeout");
    expect(statusFromError(new Error("Redirect to https://x/y is disallowed by robots.txt"), 1)).toBe("robots");
    expect(statusFromError(new Error("HTTP 302: redirect limit exceeded"), 6)).toBe("redirect_limit");
    expect(statusFromError(new Error("HTTP 302: redirect limit exceeded"), 1)).toBe(302);
    expect(statusFromError(new Error("Requests to private or local hosts are not allowed"), 0)).toBe("blocked");
    expect(statusFromError(new Error("ECONNREFUSED"), 0)).toBe("error");
  });
});

describe("visitPage", () => {
  type Fetcher = NonNullable<Parameters<typeof visitPage>[1]["fetcher"]>;

  test("retries a 503 once, then records the page", async () => {
    let calls = 0;
    const fetcher: Fetcher = async (url) => {
      calls++;
      if (calls === 1) throw new Error("Anti-Bot protection triggered: HTTP Status 503 (Service Unavailable)");
      return { text: "<title>Ok</title>", bytes: Buffer.from(""), contentType: "text/html", url, status: 200, headers: new Headers() };
    };
    const page = await visitPage(`${ORIGIN}/a`, { origin: ORIGIN, fetcher, retryDelayMs: 0 });
    expect(calls).toBe(2);
    expect(page.status).toBe(200);
    expect(page.title).toBe("Ok");
  });

  test("a 404 is not retried; a failed chain keeps its hops and where it ended", async () => {
    let calls = 0;
    const fetcher: Fetcher = async (url, opts) => {
      calls++;
      opts?.onRedirect?.({ url, status: 301, to: `${ORIGIN}/gone` });
      throw new Error("HTTP 404: Not Found");
    };
    const page = await visitPage(`${ORIGIN}/old`, { origin: ORIGIN, fetcher, retryDelayMs: 0 });
    expect(calls).toBe(1);
    expect(page.status).toBe(404);
    expect(page.redirects).toEqual([{ url: `${ORIGIN}/old`, status: 301 }]);
    expect(page.finalUrl).toBe(`${ORIGIN}/gone`);
  });

  test("a redirect to another host is recorded, not followed", async () => {
    const asked: string[] = [];
    const fetcher: Fetcher = async (url, opts) => {
      for (const to of [`${ORIGIN}/moved`, "https://discord.example/invite"]) {
        opts?.onRedirect?.({ url, status: 301, to });
        if (opts?.allowRedirect && !opts.allowRedirect(to)) throw new Error(`Redirect to ${to} is disallowed by robots.txt`);
        url = to;
      }
      return { text: "<title>Other</title>", bytes: Buffer.from(""), contentType: "text/html", url, status: 200, headers: new Headers() };
    };
    const page = await visitPage(`${ORIGIN}/chat`, { origin: ORIGIN, fetcher, allowRedirect: (u) => (asked.push(u), true) });
    expect(asked).toEqual([`${ORIGIN}/moved`]);
    expect(page).toMatchObject({ status: "offsite", finalUrl: "https://discord.example/invite", html: false });
    expect(page.redirects.map((h) => h.status)).toEqual([301, 301]);
  });

  test("a malformed URL is a failure record, not a throw", async () => {
    const page = await visitPage("not a url", { origin: ORIGIN });
    expect(page).toMatchObject({ url: "not a url", status: "error", html: false });
  });

  test("a 200 that is not HTML has no head fields", async () => {
    const fetcher: Fetcher = async (url) => ({ text: "", bytes: Buffer.from("%PDF"), contentType: "application/pdf", url, status: 200, headers: new Headers() });
    const page = await visitPage(`${ORIGIN}/f.pdf`, { origin: ORIGIN, fetcher });
    expect(page).toMatchObject({ status: 200, html: false, title: null });
  });
});
