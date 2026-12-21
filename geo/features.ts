/**
 * Page features for GEO, read from raw HTML (JSON-LD and meta first, then the
 * pruned body). Brand mentions are computed later from the stored text, so a
 * changed brand config never needs a refetch.
 */

import { parseLightDocument } from "../extractor.js";
import { hostMatches, type BrandEntity } from "./capture.js";

export type PageFormat = "forum" | "video" | "comparison" | "listicle" | "review" | "product" | "guide" | "other";

export interface PageFeatures {
  finalUrl: string;
  title: string | null;
  h1: string | null;
  metaDescriptionLength: number;
  words: number;
  h2: number;
  h3: number;
  lists: number;
  orderedListItems: number;
  tables: number;
  schemaTypes: string[];
  faq: boolean;
  published: string | null;
  modified: string | null;
  author: boolean;
  format: PageFormat;
}

export interface PageExtract {
  features: PageFeatures;
  /** Pruned body text, whitespace collapsed, capped. */
  text: string;
  /** H2/H3 texts when the page has 3 or more, else list items when 3 or more, else empty. */
  items: string[];
  /** Outbound link hosts in the pruned body, with counts. */
  linkHosts: Record<string, number>;
}

export interface EntityMention {
  name: string;
  count: number;
  links: number;
  /** 1-based index of the first heading or list item naming the entity; null when absent or not a list. */
  position: number | null;
}

const TEXT_CAP = 200_000;
const ITEM_CAP = 200;
const ITEM_LENGTH = 200;
const PRUNE = ["script", "style", "noscript", "svg", "iframe", "nav", "footer", "form", "template"];
const FORUM_DOMAINS = ["reddit.com", "quora.com", "stackexchange.com"];
const VIDEO_DOMAINS = ["youtube.com", "youtu.be", "vimeo.com"];
const COMPARISON_WORDS = ["vs", "versus", "alternative", "alternatives", "alternativa", "alternativas", "comparison", "comparativo", "compare"];
const LISTICLE_WORDS = ["best", "top", "melhores"];
const REVIEW_WORDS = ["review", "reviews", "avaliação", "análise"];
const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

export function extractPage(html: string, url: string): PageExtract {
  return extractPageFromDocument(parseLightDocument(html, url), url);
}

/**
 * Same as extractPage on a document already parsed with parseLightDocument.
 * It removes script, style, nav, footer and the other PRUNE tags from `doc`,
 * so read anything else you need from it first.
 */
export function extractPageFromDocument(doc: Document, url: string): PageExtract {
  const ld = readJsonLd(doc);
  const metas = Array.from(doc.querySelectorAll("meta"));
  const meta = (attr: "name" | "property", key: string) =>
    metas.find((m) => (m.getAttribute(attr) || "").toLowerCase() === key)?.getAttribute("content")?.trim() || null;

  const title = clean(doc.querySelector("title")?.textContent);
  const published = isoDate(ld.published) ?? isoDate(meta("property", "article:published_time")) ?? isoDate(firstTime(doc));
  const modified = isoDate(ld.modified) ?? isoDate(meta("property", "article:modified_time"));
  const author = ld.author || Boolean(meta("name", "author"));
  const metaDescriptionLength = (meta("name", "description") || "").length;

  for (const tag of PRUNE) for (const el of Array.from(doc.querySelectorAll(tag))) el.remove();
  const body = doc.body ?? doc.documentElement;

  const text = clean(blockText(body))?.slice(0, TEXT_CAP) ?? "";
  const words = text.match(WORD)?.length ?? 0;
  const h1 = clean(body?.querySelector("h1")?.textContent);
  const headings = Array.from(body?.querySelectorAll("h2, h3") ?? []);
  const h2 = headings.filter((h) => h.tagName === "H2").length;
  const h3 = headings.length - h2;
  const ordered = Array.from(body?.querySelectorAll("ol") ?? []);
  const orderedListItems = ordered.reduce((n, ol) => n + Array.from(ol.children).filter((c) => c.tagName === "LI").length, 0);
  const lists = ordered.length + (body?.querySelectorAll("ul").length ?? 0);
  const tables = body?.querySelectorAll("table").length ?? 0;
  const listItems = Array.from(body?.querySelectorAll("li") ?? []);
  const itemSource = headings.length >= 3 ? headings : listItems.length >= 3 ? listItems : [];
  const items = itemSource.slice(0, ITEM_CAP).map((el) => (clean(blockText(el)) ?? "").slice(0, ITEM_LENGTH));

  const finalUrl = url;
  const ownHost = new URL(finalUrl).hostname.replace(/^www\./, "");
  const linkHosts: Record<string, number> = {};
  for (const a of Array.from(body?.querySelectorAll("a[href]") ?? [])) {
    try {
      const target = new URL(a.getAttribute("href") || "", finalUrl);
      if (target.protocol !== "http:" && target.protocol !== "https:") continue;
      const host = target.hostname.replace(/^www\./, "");
      if (host === ownHost) continue; // outbound only: a site linking to itself names nobody
      linkHosts[host] = (linkHosts[host] ?? 0) + 1;
    } catch {
      // Malformed href: not a link we can attribute.
    }
  }

  const host = new URL(finalUrl).hostname;
  const base = { title, h1, words, h2, h3, orderedListItems };
  const features: PageFeatures = {
    finalUrl,
    title,
    h1,
    metaDescriptionLength,
    words,
    h2,
    h3,
    lists,
    orderedListItems,
    tables,
    schemaTypes: [...ld.types].sort(),
    faq: ld.types.has("FAQPage"),
    published,
    modified,
    author,
    format: classify(host, base, ld),
  };
  return { features, text, items, linkHosts };
}

export function mentionsFor(page: Pick<PageExtract, "text" | "items" | "linkHosts">, entity: BrandEntity): EntityMention {
  const pattern = entityPattern(entity);
  const count = page.text.match(pattern)?.length ?? 0;
  let links = 0;
  for (const [host, n] of Object.entries(page.linkHosts)) {
    if (entity.domains.some((d) => hostMatches(host, d))) links += n;
  }
  const index = page.items.findIndex((item) => {
    pattern.lastIndex = 0;
    return pattern.test(item);
  });
  return { name: entity.name, count, links, position: index >= 0 ? index + 1 : null };
}

/** Whole-word, case-insensitive match on the name and aliases; longer terms first so "Acme Studio" counts once. */
export function entityPattern(entity: Pick<BrandEntity, "name" | "aliases">): RegExp {
  const terms = [entity.name, ...entity.aliases].map((t) => t.trim()).filter(Boolean);
  terms.sort((a, b) => b.length - a.length);
  const alternation = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternation})(?![\\p{L}\\p{N}])`, "giu");
}

interface JsonLdFacts {
  types: Set<string>;
  topTypes: Set<string>;
  published: string | null;
  modified: string | null;
  author: boolean;
  productWithOffers: boolean;
}

function readJsonLd(doc: Document): JsonLdFacts {
  const facts: JsonLdFacts = { types: new Set(), topTypes: new Set(), published: null, modified: null, author: false, productWithOffers: false };
  let budget = 500;
  const visit = (node: unknown, depth: number, top: boolean) => {
    if (budget-- <= 0 || depth > 6 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1, top);
      return;
    }
    const obj = node as Record<string, unknown>;
    const types = typeNames(obj["@type"]);
    for (const t of types) {
      facts.types.add(t);
      if (top) facts.topTypes.add(t);
    }
    if (!facts.published && typeof obj.datePublished === "string") facts.published = obj.datePublished;
    if (!facts.modified && typeof obj.dateModified === "string") facts.modified = obj.dateModified;
    if (obj.author) facts.author = true;
    if (types.includes("Product") && obj.offers) facts.productWithOffers = true;
    for (const [key, value] of Object.entries(obj)) {
      if (key === "@graph") visit(value, depth + 1, top);
      else if (key !== "@type" && typeof value === "object") visit(value, depth + 1, false);
    }
  };
  for (const script of Array.from(doc.querySelectorAll("script"))) {
    if (!(script.getAttribute("type") || "").toLowerCase().includes("ld+json")) continue;
    try {
      visit(JSON.parse(script.textContent || ""), 0, true);
    } catch {
      // Broken JSON-LD is common; the page simply declares nothing.
    }
  }
  return facts;
}

/** "Product", "schema:Product" and "https://schema.org/Product" all become "Product". */
function typeNames(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list.filter((v): v is string => typeof v === "string" && v.length > 0).map((v) => v.split(/[/:#]/).pop() || v);
}

function classify(
  host: string,
  f: { title: string | null; h1: string | null; words: number; h2: number; h3: number; orderedListItems: number },
  ld: JsonLdFacts
): PageFormat {
  const title = f.title ?? f.h1 ?? "";
  if (FORUM_DOMAINS.some((d) => hostMatches(host, d)) || ld.types.has("DiscussionForumPosting")) return "forum";
  if (VIDEO_DOMAINS.some((d) => hostMatches(host, d)) || ld.topTypes.has("VideoObject")) return "video";
  if (hasWord(`${f.title ?? ""} ${f.h1 ?? ""}`, COMPARISON_WORDS)) return "comparison";
  const countInTitle = /(?<!\d)\d{1,2}(?!\d)/.test(title);
  if ((countInTitle || hasWord(title, LISTICLE_WORDS)) && (f.h2 + f.h3 >= 3 || f.orderedListItems >= 3)) return "listicle";
  if (ld.types.has("Review") || ld.types.has("AggregateRating") || hasWord(title, REVIEW_WORDS)) return "review";
  if (ld.productWithOffers) return "product";
  if (f.words >= 800 && f.h2 >= 3) return "guide";
  return "other";
}

function hasWord(text: string, words: string[]): boolean {
  return words.some((w) => new RegExp(`(?<![\\p{L}\\p{N}])${w}(?![\\p{L}\\p{N}])`, "iu").test(text));
}

const BLOCK_TAGS = new Set([
  "ADDRESS", "ARTICLE", "ASIDE", "BLOCKQUOTE", "BR", "DD", "DIV", "DL", "DT", "FIGCAPTION", "FIGURE", "H1", "H2", "H3", "H4", "H5", "H6",
  "HEADER", "HR", "LI", "MAIN", "OL", "P", "PRE", "SECTION", "TABLE", "TD", "TH", "TR", "UL",
]);

/** Text with a space at every block boundary: textContent glues "<li>a</li><li>b</li>" into "ab". */
export function blockText(root: Element | null | undefined): string {
  if (!root) return "";
  const parts: string[] = [];
  const stack: Array<Node | " "> = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node === " ") {
      parts.push(" ");
      continue;
    }
    if (node.nodeType === 3) {
      parts.push(node.nodeValue ?? "");
      continue;
    }
    if (node.nodeType !== 1) continue;
    const block = BLOCK_TAGS.has((node as Element).tagName);
    if (block) {
      parts.push(" ");
      stack.push(" ");
    }
    const children = node.childNodes;
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return parts.join("");
}

function firstTime(doc: Document): string | null {
  return doc.querySelector("time[datetime]")?.getAttribute("datetime") ?? null;
}

function isoDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

function clean(value: string | null | undefined): string | null {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : null;
}
