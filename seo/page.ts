/**
 * One SEO page record from one parse. Head fields and every anchor are read
 * first, then the shared GEO features pass prunes nav, footer and forms and
 * counts words and schema.org types. The HTML is not kept.
 */
import { classifyFailure } from "../errors.js";
import { fetchDocument, parseLightDocument } from "../extractor.js";
import { extractPageFromDocument } from "../geo/features.js";

/**
 * A number is the final HTTP status; the words say why there is none.
 * "offsite": a redirect left the host of the requested URL and was not followed.
 */
export type PageStatus = number | "timeout" | "blocked" | "robots" | "redirect_limit" | "offsite" | "error";

export interface Hop {
  url: string;
  status: number;
}

export interface SeoPage {
  /** Requested URL, normalized. */
  url: string;
  /** URL after redirects, normalized. When status is not a number: the hop the chain stopped at, never fetched. */
  finalUrl: string;
  status: PageStatus;
  /** Error message when status is not a number. */
  error?: string;
  redirects: Hop[];
  /** False for a 200 that is not HTML (PDF, image, plain text): no head fields to check. */
  html: boolean;
  noindex: boolean;
  title: string | null;
  description: string | null;
  canonicals: string[];
  hreflang: Array<{ code: string; href: string }>;
  lang: string | null;
  h1: number;
  schemaTypes: string[];
  words: number;
  jsonLd: number;
  jsonLdErrors: number;
  /** Links to the crawl origin, normalized, deduplicated, capped at LINK_CAP. */
  links: string[];
  /** Links to the crawl host over another scheme or with/without www. */
  variantLinks: string[];
  /** Distinct link targets on other hosts. */
  externalLinks: number;
}

export interface HeadFields {
  /** First HTML <title>, whitespace collapsed. */
  title: string | null;
  /** meta description content, trimmed only (callers decide on collapsing). */
  description: string | null;
  ogTitle: string | null;
  ogDescription: string | null;
  canonicals: string[];
  hreflang: Array<{ code: string; href: string }>;
  lang: string | null;
  viewport: boolean;
  noindex: boolean;
  /** JSON-LD blocks, and how many of them do not parse. */
  jsonLd: number;
  jsonLdErrors: number;
}

/** Title and meta description lengths, in characters; `audit`'s checklist uses the same. */
export const SEO_LIMITS = { title: [20, 65], description: [70, 165] } as const;

export const inRange = (n: number, [min, max]: readonly [number, number]) => n >= min && n <= max;

const LINK_CAP = 1000;
const VARIANT_CAP = 50;
/** Descriptions are stored up to this length; one this long may be longer on the page. */
export const DESCRIPTION_CAP = 1000;
const HOP_LIMIT = 5;

/** Fragment dropped, scheme and host lowercased, default port dropped; path and query as written. Null for non-http(s). */
export function normalizeUrl(raw: string, base?: string): string | null {
  try {
    const url = new URL(raw.trim(), base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

const collapse = (value: string | null | undefined): string | null => {
  const text = (value ?? "").replace(/\s+/g, " ").trim();
  return text.length > 0 ? text : null;
};

const relTokens = (el: Element) => (el.getAttribute("rel") || "").toLowerCase().split(/\s+/);

/** Head fields as Google reads them; also the checklist source for `audit`. */
export function readHead(doc: Document): HeadFields {
  const base = doc.baseURI;
  const metas = Array.from(doc.querySelectorAll("meta"));
  const meta = (attr: "name" | "property", key: string) =>
    metas.find((m) => (m.getAttribute(attr) || "").trim().toLowerCase() === key)?.getAttribute("content")?.trim() || null;
  const headLinks = Array.from(doc.head?.querySelectorAll("link[rel][href]") ?? []);

  const canonicals: string[] = [];
  const hreflang: Array<{ code: string; href: string }> = [];
  for (const link of headLinks) {
    const href = normalizeUrl(link.getAttribute("href") || "", base);
    if (!href) continue;
    const rel = relTokens(link);
    if (rel.includes("canonical")) canonicals.push(href);
    const code = link.getAttribute("hreflang")?.trim();
    if (rel.includes("alternate") && code) hreflang.push({ code, href });
  }

  let noindex = false;
  for (const m of metas) {
    const name = (m.getAttribute("name") || "").trim().toLowerCase();
    if (name !== "robots" && name !== "googlebot") continue;
    if (directives(m.getAttribute("content")).some((d) => d === "noindex" || d === "none")) noindex = true;
  }

  let jsonLd = 0;
  let jsonLdErrors = 0;
  for (const script of Array.from(doc.querySelectorAll("script"))) {
    if (!(script.getAttribute("type") || "").toLowerCase().includes("ld+json")) continue;
    jsonLd++;
    try {
      JSON.parse(script.textContent || "");
    } catch {
      jsonLdErrors++;
    }
  }

  return {
    title: collapse(doc.querySelector("title:not(svg title)")?.textContent),
    description: meta("name", "description"),
    ogTitle: meta("property", "og:title"),
    ogDescription: meta("property", "og:description"),
    canonicals,
    hreflang,
    lang: doc.documentElement?.getAttribute("lang")?.trim() || null,
    viewport: metas.some((m) => (m.getAttribute("name") || "").trim().toLowerCase() === "viewport"),
    noindex,
    jsonLd,
    jsonLdErrors,
  };
}

function directives(content: string | null | undefined): string[] {
  return (content || "").toLowerCase().split(",").map((d) => d.trim()).filter(Boolean);
}

// Directives that carry a value after a colon, so "max-snippet: 20" is not a user agent.
const VALUE_DIRECTIVES = new Set(["unavailable_after", "max-snippet", "max-image-preview", "max-video-preview"]);

/** True when an X-Robots-Tag value keeps Google from indexing: bare or googlebot-scoped noindex/none. */
export function xRobotsNoindex(header: string | null | undefined): boolean {
  if (!header) return false;
  let agent: string | null = null;
  for (const part of header.toLowerCase().split(",")) {
    let directive = part.trim();
    const scoped = /^([a-z0-9_-]+)\s*:\s*(.*)$/.exec(directive);
    if (scoped && !VALUE_DIRECTIVES.has(scoped[1])) {
      agent = scoped[1];
      directive = scoped[2].trim();
    }
    if (agent !== null && agent !== "googlebot") continue;
    if (directive === "noindex" || directive === "none") return true;
  }
  return false;
}

export interface FetchFacts {
  url: string;
  finalUrl: string;
  status: number;
  redirects: Hop[];
  headers?: Headers;
  /** Crawl origin: links to it are internal, links to its host variants are reported. */
  origin: string;
}

/** Build the record from a fetched HTML page. */
export function pageFromHtml(html: string, facts: FetchFacts): SeoPage {
  const finalUrl = normalizeUrl(facts.finalUrl) ?? facts.finalUrl;
  const doc = parseLightDocument(html, finalUrl);
  const head = readHead(doc);
  const origin = new URL(facts.origin);
  const bareHost = origin.hostname.replace(/^www\./, "");

  const links = new Set<string>();
  const variants = new Set<string>();
  const external = new Set<string>();
  for (const a of Array.from(doc.querySelectorAll("a[href]"))) {
    const target = normalizeUrl(a.getAttribute("href") || "", doc.baseURI);
    if (!target) continue;
    const url = new URL(target);
    if (url.origin === origin.origin) {
      if (links.size < LINK_CAP) links.add(target);
    } else if (url.hostname.replace(/^www\./, "") === bareHost) {
      if (variants.size < VARIANT_CAP) variants.add(target);
    } else {
      external.add(url.hostname);
    }
  }

  const h1 = doc.querySelectorAll("h1").length;
  // Prunes nav, footer, forms and scripts from doc: everything above must come first.
  const { features } = extractPageFromDocument(doc, finalUrl);
  const description = collapse(head.description);
  return {
    url: normalizeUrl(facts.url) ?? facts.url,
    finalUrl,
    status: facts.status,
    redirects: facts.redirects,
    html: true,
    noindex: head.noindex || xRobotsNoindex(facts.headers?.get("x-robots-tag")),
    title: head.title,
    description: description ? description.slice(0, DESCRIPTION_CAP) : null,
    canonicals: head.canonicals,
    hreflang: head.hreflang,
    lang: head.lang,
    h1,
    schemaTypes: features.schemaTypes,
    words: features.words,
    jsonLd: head.jsonLd,
    jsonLdErrors: head.jsonLdErrors,
    links: [...links],
    variantLinks: [...variants],
    externalLinks: external.size,
  };
}

/** A record for a page with no HTML to read: a failure, or a 200 that is not HTML. */
export function emptyPage(url: string, finalUrl: string, status: PageStatus, redirects: Hop[], extra: Partial<SeoPage> = {}): SeoPage {
  return {
    url: normalizeUrl(url) ?? url,
    finalUrl: normalizeUrl(finalUrl) ?? finalUrl,
    status,
    redirects,
    html: false,
    noindex: false,
    title: null,
    description: null,
    canonicals: [],
    hreflang: [],
    lang: null,
    h1: 0,
    schemaTypes: [],
    words: 0,
    jsonLd: 0,
    jsonLdErrors: 0,
    links: [],
    variantLinks: [],
    externalLinks: 0,
    ...extra,
  };
}

/** Status for a failed fetch; `hops` is how many redirects were followed before it. */
export function statusFromError(error: unknown, hops: number): PageStatus {
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (/disallowed by robots\.txt/.test(message)) return "robots";
  if (/redirect limit exceeded/.test(message) && hops > HOP_LIMIT) return "redirect_limit";
  // "HTTP 404: Not Found" from fetchDocument, "HTTP Status 503 (...)" from the anti-bot check.
  const status = Number(/^HTTP (\d{3})\b|HTTP Status (\d{3})\b/.exec(message)?.slice(1).find(Boolean) || 0);
  if (status) return status;
  const kind = classifyFailure(error);
  if (kind === "timeout") return "timeout";
  if (kind === "anti_bot" || kind === "blocked_private") return "blocked";
  return "error";
}

export interface VisitOptions {
  origin: string;
  timeoutMs?: number;
  proxy?: string;
  /** robots.txt veto for same-host redirect hops. A hop to another host is never followed. */
  allowRedirect?: (url: string) => boolean;
  /** Wait before the one retry of a 429 or 5xx (default 1 s). */
  retryDelayMs?: number;
  /** Test seam. */
  fetcher?: typeof fetchDocument;
}

const RETRYABLE = (status: PageStatus) => status === 429 || (typeof status === "number" && status >= 500);

/**
 * Fetch one page and build its record. Never throws: failures are records. A 429 or 5xx is retried once.
 * A redirect to another host ends the visit with status "offsite": the audit reads one host, and the
 * other host's robots.txt was never asked.
 */
export async function visitPage(url: string, options: VisitOptions): Promise<SeoPage> {
  const fetcher = options.fetcher ?? fetchDocument;
  // A malformed URL leaves host null; fetchDocument then rejects it inside the try below.
  const host = URL.canParse(url) ? new URL(url).hostname : null;
  let hops: Hop[] = [];
  // Where the chain was heading when it stopped (the 404 after a 301, the hop robots.txt vetoed).
  let lastTarget = url;
  let offsite = false;
  const attempt = () => {
    hops = [];
    lastTarget = url;
    offsite = false;
    return fetcher(url, {
      timeoutMs: options.timeoutMs ?? 15000,
      proxy: options.proxy,
      allowRedirect: (next) => {
        if (new URL(next).hostname !== host) {
          offsite = true;
          return false;
        }
        return options.allowRedirect?.(next) ?? true;
      },
      onRedirect: (hop) => {
        hops.push({ url: normalizeUrl(hop.url) ?? hop.url, status: hop.status });
        lastTarget = hop.to;
      },
    });
  };
  try {
    let doc;
    try {
      doc = await attempt();
    } catch (err) {
      if (!RETRYABLE(statusFromError(err, hops.length))) throw err;
      await Bun.sleep(options.retryDelayMs ?? 1000);
      doc = await attempt();
    }
    const finalUrl = doc.url ?? url;
    const status = doc.status ?? 200;
    const type = doc.contentType.toLowerCase();
    const isHtml = type.includes("html") || (!type && /<html|<!doctype html/i.test(doc.text.slice(0, 1000)));
    if (!isHtml) return emptyPage(url, finalUrl, status, hops);
    return pageFromHtml(doc.text, { url, finalUrl, status, redirects: hops, headers: doc.headers, origin: options.origin });
  } catch (err) {
    if (offsite) return emptyPage(url, normalizeUrl(lastTarget) ?? lastTarget, "offsite", hops);
    const status = statusFromError(err, hops.length);
    return emptyPage(url, lastTarget, status, hops, typeof status === "number" ? {} : { error: (err as Error)?.message ?? String(err) });
  }
}
