/**
 * The capture format every GEO source produces, and the brand config a report
 * reads. See docs/specs/geo-ai-search.md.
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { readCappedFile } from "./files.js";

export interface Source {
  /** Normalized: no fragment, no utm_* parameters. */
  url: string;
  domain: string;
  title: string | null;
  snippet: string | null;
}

export interface Capture {
  /** sha256(conversation id + assistant message id), first 24 hex chars. */
  id: string;
  engine: "chatgpt";
  model: string | null;
  source: "conversation-json" | "har" | "captures-json";
  capturedAt: string;
  market: string;
  prompt: string;
  /** Stored locally; reports print it only with --detail. */
  answer: string;
  /** null: the payload has no fan-out field at all. */
  queries: string[] | null;
  /** null: the payload has no results field; []: it searched and saw nothing. */
  retrieved: Source[] | null;
  cited: Source[];
}

const domainSchema = z
  .string()
  .min(1)
  .max(253)
  .transform(normalizeDomain)
  .refine((d) => /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(d), "expected a domain such as example.com");

const entitySchema = z.object({
  name: z.string().trim().min(1).max(100),
  domains: z.array(domainSchema).max(20).default([]),
  aliases: z.array(z.string().trim().min(1).max(100)).max(20).default([]),
});

export const brandConfigSchema = z.object({
  brand: entitySchema.extend({ domains: z.array(domainSchema).min(1).max(20) }),
  competitors: z.array(entitySchema).max(50).default([]),
  market: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/, "expected a market such as pt-BR or en-GB"),
  prompts: z.array(z.string().trim().min(1).max(500)).max(200).default([]),
});

export type BrandConfig = z.infer<typeof brandConfigSchema>;
export type BrandEntity = z.infer<typeof entitySchema>;

const sourceSchema = z.object({
  url: z.string(),
  domain: z.string().optional(),
  title: z.string().nullable().optional(),
  snippet: z.string().nullable().optional(),
});

/** Our own format, for hand-written captures and for other tools that emit it. */
const captureFileSchema = z.array(
  z.object({
    id: z.string().min(1).max(200),
    engine: z.literal("chatgpt").default("chatgpt"),
    model: z.string().nullable().default(null),
    capturedAt: z.string().refine((v) => !Number.isNaN(Date.parse(v)), "expected an ISO date"),
    prompt: z.string().min(1).max(10_000),
    answer: z.string().max(200_000).default(""),
    queries: z.array(z.string().max(500)).nullable().default(null),
    retrieved: z.array(sourceSchema).nullable().default(null),
    cited: z.array(sourceSchema).default([]),
  })
);

export function parseBrandConfig(value: unknown): BrandConfig {
  const parsed = brandConfigSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`Invalid brand config at ${issue.path.join(".") || "(root)"}: ${issue.message}`);
  }
  return parsed.data;
}

export async function loadBrandConfig(path: string): Promise<BrandConfig> {
  let value: unknown;
  try {
    value = JSON.parse(await readCappedFile(path, 1024 * 1024, "Brand config"));
  } catch (err) {
    throw new Error(`Cannot read brand config ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return parseBrandConfig(value);
}

/** Captures from our own JSON format, or null when the value is not that format. */
export function capturesFromJson(value: unknown, market: string): Capture[] | null {
  const list = Array.isArray(value) ? value : (value as { captures?: unknown })?.captures;
  const parsed = captureFileSchema.safeParse(list);
  if (!parsed.success) return null;
  return parsed.data.map((c) => ({
    id: c.id,
    engine: c.engine,
    model: c.model,
    source: "captures-json" as const,
    capturedAt: new Date(c.capturedAt).toISOString(),
    market,
    prompt: c.prompt.trim(),
    answer: c.answer,
    queries: c.queries,
    retrieved: c.retrieved === null ? null : toSources(c.retrieved),
    cited: toSources(c.cited),
  }));
}

function toSources(items: Array<z.infer<typeof sourceSchema>>): Source[] {
  const seen = new Set<string>();
  const out: Source[] = [];
  for (const item of items) {
    const source = toSource(item.url, item.title ?? null, item.snippet ?? null);
    if (!source || seen.has(source.url)) continue;
    seen.add(source.url);
    out.push(source);
  }
  return out;
}

export function toSource(rawUrl: string, title: string | null = null, snippet: string | null = null): Source | null {
  const url = normalizeUrl(rawUrl);
  if (!url) return null;
  return { url, domain: domainOf(url), title, snippet };
}

/** http(s) only; drops the fragment, utm_* parameters and an empty query. */
export function normalizeUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  // Touch the query only when it carries utm_*: rewriting it re-encodes every other parameter.
  const keys = [...url.searchParams.keys()];
  const tracking = keys.filter((key) => key.toLowerCase().startsWith("utm_"));
  if (tracking.length > 0) {
    for (const key of tracking) url.searchParams.delete(key);
    if (tracking.length === keys.length) url.search = "";
  } else if (url.search === "") {
    url.search = ""; // "x?" with an empty query becomes "x"
  }
  return url.href;
}

export function domainOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "");
}

export function normalizeDomain(value: string): string {
  const trimmed = value.trim().toLowerCase();
  let host = trimmed.split("/")[0];
  if (/^[a-z]+:\/\//.test(trimmed)) {
    try {
      host = new URL(trimmed).hostname;
    } catch {
      host = trimmed;
    }
  }
  return host.replace(/^www\./, "");
}

/** True when host is the domain itself or one of its subdomains. */
export function hostMatches(host: string, domain: string): boolean {
  const h = host.replace(/^www\./, "").toLowerCase();
  return h === domain || h.endsWith(`.${domain}`);
}

export function captureId(conversationId: string, messageId: string): string {
  return createHash("sha256").update(`${conversationId}\u0000${messageId}`).digest("hex").slice(0, 24);
}
