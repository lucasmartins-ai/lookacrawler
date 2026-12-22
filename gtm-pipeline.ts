/**
 * GTM pipeline: Maps discovery -> enrichment -> outreach copy draft -> sink.
 *
 * Draft only: no message is sent. With a TypeSafe key, the niche, the lead names
 * and categories, and names found on their sites go to api.typesafe.ai (see
 * jev.ts; LOOKACRAWLER_JEV=off stops it). Copy states only what was observed (name,
 * city, Google rating) and is linted by anti-slop-linter; review before use.
 */

import { writeFile } from "node:fs/promises";
import { discoverLocalLeads, type GoogleMapsLead } from "./maps-bridge.js";
import { deepEnrichLead, mapsEvidence, type EnrichedLeadResult } from "./enrichment-bridge.js";
import { extractDomain, type Locale } from "./competitor-intelligence.js";
import { lintAntiSlop } from "./anti-slop-linter.js";
import { toSafeCsv } from "./csv-safe.js";
import { jevAsk, type JevAsk } from "./jev.js";

export type Channel = "WHATSAPP" | "EMAIL" | "INSTAGRAM_DM" | "PHONE";

export interface GtmOptions {
  niche: string;
  location?: string;
  limit?: number;
  /** What you offer, in one short phrase, used verbatim in the draft. */
  offer?: string;
  /** "auto" picks from the lead's country/address. */
  locale?: Locale | "auto";
  mode?: "fast" | "deep";
  concurrency?: number;
  /** Lead source; defaults to the Maps scraper. Injectable so tests stay offline. */
  discover?: (query: string, opts: { limit: number }) => Promise<{ data: GoogleMapsLead[]; total: number; success?: boolean; error?: string }>;
  /** Skip leads Jev judges outside the niche before crawling them (default on; no-op without a key). */
  nicheGate?: boolean;
  /** Jev judgment function; injectable so tests stay offline. */
  ask?: JevAsk;
}

export interface GtmItem {
  title: string;
  domain: string;
  website?: string;
  address?: string;
  phone?: string;
  whatsapp?: string;
  emails: string[];
  decisionMakers: string[];
  instagram?: string;
  linkedin?: string;
  facebook?: string;
  rating?: number;
  reviews?: number;
  enrichmentSuccess: boolean;
  channel: Channel;
  destination: string;
  locale: Locale;
  outreachCopy: string;
  slopScore: number;
  error?: string;
}

export interface GtmResult {
  query: string;
  totalDiscovered: number;
  totalEnriched: number;
  durationMs: number;
  items: GtmItem[];
  /** Leads dropped by the niche gate: not crawled, no draft. */
  skipped: { title: string; category?: string; nicheFit: number }[];
}

// ponytail: one request for the whole batch (fine for tens of leads); chunk it if limits grow.
// One run on 2026-11-16 over 179 real Maps leads (160 Goiás, 8 niches + 19 Bristol dentists) and
// 8 synthetic: every clear miss scored <= 0.24, every real business >= 0.45. Tuned on that same
// set, mostly positives: re-check against reviewed runs before raising it.
const NICHE_MISS = 0.3;

/** Splits Maps results into leads worth crawling and clear niche misses. Fails open. */
export async function splitByNiche(
  leads: GoogleMapsLead[],
  niche: string,
  location: string | undefined,
  ask: JevAsk = jevAsk
): Promise<{ keep: GoogleMapsLead[]; skipped: GtmResult["skipped"] }> {
  if (leads.length === 0) return { keep: leads, skipped: [] };
  const questions = Object.fromEntries(
    leads.map((_, i) => [
      `fit_${i}`,
      {
        type: "noul" as const,
        // "supplier" must not be an exclusion: Google labels solar installers "Fornecedor de
        // equipamentos a energia solar", and the old wording scored 9 real ones 0.03-0.17.
        instructions: `Does \`leads[${i}]\` itself do or sell what \`search.niche\` describes, to that niche's customers? A Google category like "Fornecedor de X" or "X supplier" usually means a company that sells or installs X, which counts. Answer no only for a clearly different kind of place that matched the words: a shop of related goods when the niche is a service, a school or course, an association, a public place, or something unrelated.`,
      },
    ])
  );
  const answers = await ask(
    "lookacrawler_niche_fit",
    { search: { niche, location: location ?? "any" }, leads: leads.map((l) => ({ name: l.title, category: l.category ?? "unknown" })) },
    questions
  );
  if (!answers) return { keep: leads, skipped: [] };
  const keep: GoogleMapsLead[] = [];
  const skipped: GtmResult["skipped"] = [];
  leads.forEach((lead, i) => {
    const fit = answers[`fit_${i}`]?.noul;
    if (typeof fit === "number" && fit < NICHE_MISS) skipped.push({ title: lead.title, category: lead.category, nicheFit: fit });
    else keep.push(lead);
  });
  return { keep, skipped };
}

// Drafts exist in pt-BR and English only: Portuguese for BR/PT, English elsewhere.
const PT_COUNTRIES = new Set(["BR", "PT"]);

/** Country from Maps wins; otherwise a keyword/postcode guess over address + location. */
export function detectLocale(lead?: Partial<GoogleMapsLead>, address?: string, location?: string): Locale {
  const country = lead?.complete_address?.country?.toUpperCase();
  if (country) return PT_COUNTRIES.has(country) ? "pt" : "en";
  const text = `${address || ""} ${location || ""}`.toLowerCase();
  if (/\b(uk|united kingdom|england|scotland|wales|ireland|usa|united states|australia|canada)\b/.test(text)) return "en";
  if (/\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b/.test(text)) return "en"; // UK postcode
  return "pt";
}

function cityOf(address?: string): string | undefined {
  if (!address) return undefined;
  const br = address.match(/([A-Za-zÀ-ÖØ-öø-ÿ ]{3,})\s*-\s*[A-Z]{2}\b/); // "Cidade - UF"
  if (br) return br[1].split(",").pop()!.trim();
  const parts = address.split(/[,;]/).map((p) => p.trim()).filter(Boolean);
  const candidate = parts.length >= 2 ? parts[parts.length - 2] : undefined;
  return candidate && !/\d/.test(candidate) ? candidate : undefined;
}

const DEFAULT_OFFER = {
  pt: "automações de resposta e agendamento para reduzir contatos perdidos",
  en: "reply and booking automation that cuts missed enquiries",
};

/** Draft one message from observed facts only. */
export function draftOutreach(
  lead: EnrichedLeadResult,
  raw: Partial<GoogleMapsLead> | undefined,
  opts: { niche: string; location?: string; offer?: string; locale?: Locale | "auto" }
): { channel: Channel; destination: string; locale: Locale; copy: string } {
  const channel: Channel = lead.whatsapp ? "WHATSAPP" : lead.emails.length ? "EMAIL" : lead.socialLinks.instagram ? "INSTAGRAM_DM" : "PHONE";
  const destination = lead.whatsapp || lead.emails[0] || lead.socialLinks.instagram || lead.phone || "";
  const locale = opts.locale && opts.locale !== "auto" ? opts.locale : detectLocale(raw, lead.address, opts.location);
  const en = locale === "en";
  const offer = opts.offer?.trim() || DEFAULT_OFFER[locale];
  const found = raw?.complete_address?.city || cityOf(lead.address);
  const city = found && !lead.title.toLowerCase().includes(found.toLowerCase()) ? found : undefined; // "Clinic - Goiânia em Goiânia"
  const person = lead.decisionMakers[0];
  const rating = lead.rating && lead.reviews ? (en ? ` (${lead.rating}★, ${lead.reviews} Google reviews)` : ` (nota ${lead.rating}★, ${lead.reviews} avaliações no Google)`) : "";

  const copy = en
    ? `Hi ${person || `${lead.title} team`},\n\nI came across ${lead.title}${city ? ` in ${city}` : ""}${rating}.\n\nI work on ${offer} for ${opts.niche} businesses.\n\nWould a 10-minute call this week be useful?`
    : `Olá ${person || `equipe da ${lead.title}`}, tudo bem?\n\nConheci a ${lead.title}${city ? ` em ${city}` : ""}${rating}.\n\nTrabalho com ${offer} para negócios de ${opts.niche}.\n\nFaz sentido conversarmos 10 minutos esta semana?`;
  return { channel, destination, locale, copy };
}

/** A lead with no usable site is kept (phone/WhatsApp from Maps) but not crawled. */
function bareLead(raw: GoogleMapsLead): EnrichedLeadResult {
  return {
    title: raw.title, category: raw.category, address: raw.address, phone: raw.phone, whatsapp: raw.whatsapp_link,
    website: raw.web_site, rating: raw.review_rating, reviews: raw.review_count,
    emails: raw.emails ? [...raw.emails] : [], socialLinks: {}, additionalPhones: [], decisionMakers: [],
    markdownSummary: "", estimatedTokens: 0, sourcePagesCrawled: [], enrichmentSuccess: false,
    evidence: mapsEvidence(raw, [...new Set(raw.emails ?? [])], new Date().toISOString()),
  };
}

export async function runGtmPipeline(options: GtmOptions): Promise<GtmResult> {
  const start = Date.now();
  const query = [options.niche, options.location].filter(Boolean).join(" ");
  const limit = Math.max(1, options.limit ?? 5);
  const concurrency = Math.max(1, Math.min(5, options.concurrency ?? 3));

  const found = await (options.discover ?? discoverLocalLeads)(query, { limit });
  // Zero leads from a search that failed must not overwrite a lead file as if it were the answer.
  if (found.success === false) throw new Error(found.error || "Google Maps search failed");
  const ask = options.ask ?? jevAsk;
  const { keep: leads, skipped } =
    options.nicheGate === false
      ? { keep: found.data.slice(0, limit), skipped: [] }
      : await splitByNiche(found.data.slice(0, limit), options.niche, options.location, ask);

  let enriched = 0;
  const items: GtmItem[] = new Array(leads.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, leads.length) }, async () => {
      while (next < leads.length) {
        const i = next++;
        const raw = leads[i];
        let lead = bareLead(raw);
        if (raw.web_site?.startsWith("http")) {
          lead = await deepEnrichLead(raw, { mode: options.mode ?? "fast" }, ask);
          if (lead.enrichmentSuccess) enriched++;
        }
        const o = draftOutreach(lead, raw, { niche: options.niche, location: options.location, offer: options.offer, locale: options.locale });
        items[i] = {
          title: lead.title,
          domain: extractDomain(lead.website, lead.title),
          website: lead.website,
          address: lead.address,
          phone: lead.phone,
          whatsapp: lead.whatsapp,
          emails: lead.emails,
          decisionMakers: lead.decisionMakers,
          instagram: lead.socialLinks.instagram,
          linkedin: lead.socialLinks.linkedin,
          facebook: lead.socialLinks.facebook,
          rating: lead.rating,
          reviews: lead.reviews,
          enrichmentSuccess: lead.enrichmentSuccess,
          channel: o.channel,
          destination: o.destination,
          locale: o.locale,
          outreachCopy: o.copy,
          slopScore: lintAntiSlop(o.copy, o.locale).slopScore,
          ...(lead.error ? { error: lead.error } : {}),
        };
      }
    })
  );

  return { query, totalDiscovered: found.total, totalEnriched: enriched, durationMs: Date.now() - start, items, skipped };
}

const CSV_HEADERS = ["title", "domain", "website", "address", "phone", "whatsapp", "emails", "decisionMakers", "instagram", "linkedin", "facebook", "rating", "reviews", "channel", "destination", "locale", "slopScore", "outreachCopy", "error"];

/** `.csv` -> formula-injection-safe CSV; anything else -> JSONL (one item per line). */
export async function writeGtmSink(file: string, items: GtmItem[]): Promise<void> {
  if (/\.csv$/i.test(file)) {
    const rows = items.map((it) => CSV_HEADERS.map((h) => {
      const v = (it as unknown as Record<string, unknown>)[h];
      return Array.isArray(v) ? v.join("; ") : (v as string | number | undefined);
    }));
    await writeFile(file, toSafeCsv(CSV_HEADERS, rows), "utf8");
  } else {
    await writeFile(file, items.map((it) => JSON.stringify(it)).join("\n") + (items.length ? "\n" : ""), "utf8");
  }
}
