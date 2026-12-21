import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { extractPage, mentionsFor } from "./features";

const page = (name: string, url = `https://pages.example/${name}`) =>
  extractPage(readFileSync(join(import.meta.dir, "../fixtures/geo/pages", `${name}.html`), "utf8"), url);
const html = (body: string, head = "") => `<!doctype html><html><head>${head}</head><body>${body}</body></html>`;

const acme = { name: "Acme", domains: ["acme.example"], aliases: ["Acme Studio"] };
const rival = { name: "Rival", domains: ["rival.example"], aliases: [] };

describe("features", () => {
  test("listicle: count in the title and three headings; JSON-LD @graph dates and author", () => {
    const p = page("listicle");
    expect(p.features.format).toBe("listicle");
    expect(p.features.h2).toBe(3);
    expect(p.features.tables).toBe(1);
    expect(p.features.schemaTypes).toEqual(["Article", "BreadcrumbList", "Person"]);
    expect(p.features.published).toBe("2026-11-01T00:00:00.000Z");
    expect(p.features.modified).toBe("2026-12-01T00:00:00.000Z");
    expect(p.features.author).toBe(true);
    expect(p.items).toEqual(["1. Rival", "2. Northwind Tools", "3. Basecamp-style boards"]);
  });

  test("nav and footer are pruned before mentions are counted", () => {
    const p = page("listicle");
    expect(mentionsFor(p, acme)).toEqual({ name: "Acme", count: 0, links: 0, position: null });
    expect(mentionsFor(p, rival)).toEqual({ name: "Rival", count: 4, links: 1, position: 1 });
  });

  test("comparison wins over listicle; whole words only; longer alias counts once", () => {
    const p = page("comparison");
    expect(p.features.format).toBe("comparison");
    // "Acme vs Rival" (title is not body text), h1 "Acme", 2x "Acme Studio" in text, 1 in the list. Not Acmeville; ACME counts (case-insensitive).
    const m = mentionsFor(p, acme);
    expect(m.count).toBe(5);
    expect(m.position).toBe(2);
  });

  test("FAQ schema and a long guide", () => {
    const p = page("faq-guide");
    expect(p.features.faq).toBe(true);
    expect(p.features.format).toBe("guide");
    expect(p.features.words).toBeGreaterThan(800);
    expect(p.features.published).toBe("2026-10-15T00:00:00.000Z");
  });

  test("product needs offers; broken JSON-LD is ignored", () => {
    expect(page("product").features.format).toBe("product");
    expect(extractPage(html("<p>x</p>", `<script type="application/ld+json">{"@type":"Product"}</script>`), "https://p.example/").features.format).toBe("other");
  });

  test("review by title word", () => {
    expect(page("review").features.format).toBe("review");
  });

  test("forum and video by domain", () => {
    expect(page("review", "https://www.reddit.com/r/x/comments/1/").features.format).toBe("forum");
    expect(page("review", "https://youtube.com/watch?v=1").features.format).toBe("video");
  });

  test("a JS shell has no words", () => {
    const p = page("js-shell");
    expect(p.features.words).toBe(0);
    expect(p.features.format).toBe("other");
  });

  test("schema.org URLs as types", () => {
    const p = extractPage(html("", `<script type="application/ld+json">{"@type":"https://schema.org/FAQPage"}</script>`), "https://p.example/");
    expect(p.features.faq).toBe(true);
  });

  test("only outbound links count; www is folded; mailto is skipped", () => {
    const p = extractPage(
      html(`<a href="/x">x</a><a href="#top">t</a><a href="https://www.rival.example/a">r</a><a href="//rival.example/b">r</a><a href="mailto:a@b.c">m</a>`),
      "https://www.blog.example/p"
    );
    expect(p.linkHosts).toEqual({ "rival.example": 2 });
    const own = extractPage(html(`<a href="/x">x</a><a href="https://rival.example/a">r</a>`), "https://rival.example/p");
    expect(own.linkHosts).toEqual({});
  });
});
