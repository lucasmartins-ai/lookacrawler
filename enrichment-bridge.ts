import { autoStealthEnabled, fetchRawHtml, fetchRawPage, processHtmlToMarkdown, withEscalationHint, type LinkFormat, type ImageMode } from "./extractor.js";
import { getCachedPageEntry, setCachedPage, buildCacheKey } from "./cache.js";
import { validateTargetUrl } from "./security.js";
import { extractContacts, type ContactEvidence } from "./contacts.js";
import type { GoogleMapsLead } from "./maps-bridge.js";
import { countryToRegion, findPhones, normalizePhone } from "./quality/phone.js";
import { cleanEmails, findEmails } from "./quality/email.js";
import { formatCnpj } from "./quality/cnpj.js";
import { jevAsk, type JevAsk } from "./jev.js";
import { classifyFailure, type FailureStatus } from "./errors.js";

export interface EnrichedLeadResult {
  title: string;
  category?: string;
  address?: string;
  phone?: string;
  whatsapp?: string;
  website?: string;
  rating?: number;
  reviews?: number;
  latitude?: number;
  longitude?: number;

  // Enriched fields
  emails: string[];
  socialLinks: {
    instagram?: string;
    linkedin?: string;
    facebook?: string;
    youtube?: string;
    twitter?: string;
  };
  additionalPhones: string[];
  decisionMakers: string[];
  markdownSummary: string;
  estimatedTokens: number;
  enrichedFromUrl?: string;
  sourcePagesCrawled: string[];
  enrichmentSuccess: boolean;
  error?: string;
  /** Why enrichment failed, when it did (see errors.ts). */
  status?: FailureStatus;
  /** Non-fatal problems: the result is usable but partial. */
  warnings?: string[];

  // Normalized details
  /** DV-valid CNPJs printed on the company site, unmasked. */
  cnpjFromSite?: string[];
  /**
   * One entry per value in `emails`, `additionalPhones` and `phone`: the page
   * it was read from and when. Values the lead arrived with (Maps listing or
   * caller input) point at the lead's Maps `link`, or "input" when it has
   * none, and carry the time the enrichment received them.
   */
  evidence: ContactEvidence[];
}

/** Evidence for the emails and phone a lead arrived with (Maps listing or caller input). */
export function mapsEvidence(
  lead: { link?: string; phone?: string },
  emails: string[],
  observedAt: string
): ContactEvidence[] {
  const source_url = lead.link || "input";
  const out: ContactEvidence[] = emails.map((value) => ({ type: "email", value, source_url, observed_at: observedAt }));
  if (lead.phone) out.push({ type: "phone", value: lead.phone, source_url, observed_at: observedAt });
  return out;
}

type EnrichOptions = {
  mode?: "fast" | "deep";
  crawlContactPages?: boolean;
  linkFormat?: LinkFormat;
  imageMode?: ImageMode;
};

/**
 * Fetch the raw home HTML once. Fast mode escalates to the browser when the
 * plain fetch is stopped by an anti-bot page and LOOKACRAWLER_AUTO_STEALTH is
 * on, mirroring extractFast.
 */
async function fetchHome(url: string, mode: "fast" | "deep"): Promise<{ html: string; finalUrl: string }> {
  try {
    return await fetchRawPage(url, mode);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (mode === "fast" && /Anti-Bot protection|cloudflare|just a moment/i.test(message)) {
      if (!autoStealthEnabled()) throw withEscalationHint(error);
      return fetchRawPage(url, "deep", { maxRetries: 2 });
    }
    throw error;
  }
}

function hostOf(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

/**
 * Deeply enrich a company or Google Maps lead using LookaCrawler's token-optimized engine.
 *
 * The home page is fetched once: the same raw HTML feeds contact extraction
 * (which needs <nav>/<footer>) and, on a cache miss, the markdown summary.
 */
// Unicode letters so "Dr. João Antônio" matches; "de/da/dos" particles allowed inside a name.
const PERSON_RE =
  /(?:Dra?\.|Diretora?|Fundadora?|Sócia|Sócio|CEO|Proprietária|Proprietário|Cirurgiã|Cirurgião|Owner|Founder|Director)[:\s]+(\p{Lu}\p{Ll}+(?:\s+(?:d[aeo]s?\s+)?\p{Lu}\p{Ll}+){1,3})/gu;

export function findPersonCandidates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(PERSON_RE)) {
    const name = m[1].trim();
    if (!out.includes(name)) out.push(name);
  }
  return out.slice(0, 8);
}

/**
 * Without Jev every candidate is kept (old behaviour). With Jev the picked
 * name goes first; "none" clears the list so outreach never greets a phrase
 * like "Consultas Online". Jev can only choose among spans found in the page.
 */
export async function pickDecisionMaker(
  candidates: string[],
  text: string,
  lead: { title: string; category?: string },
  ask: JevAsk = jevAsk
): Promise<string[]> {
  if (candidates.length === 0) return [];
  const evidence = candidates.map((c) => {
    const i = text.indexOf(c);
    return text.slice(Math.max(0, i - 80), i + c.length + 80).replace(/\s+/g, " ");
  });
  const criteria: Record<string, string | null> = Object.fromEntries(candidates.map((c) => [c, null]));
  criteria.none = "No candidate is a real person who leads or represents this business";
  const answers = await ask(
    "lookacrawler_decision_maker",
    { business: { name: lead.title, category: lead.category ?? "unknown" }, candidates, evidence },
    {
      decision_maker: {
        type: "choice",
        instructions:
          "Which candidate is a real person who owns, founded, directs or is the lead professional of `business`? `evidence[i]` is the page text around `candidates[i]`.",
        criteria,
      },
    }
  );
  const pick = answers?.decision_maker?.choice;
  if (!pick) return candidates;
  if (pick === "none") return [];
  return candidates.includes(pick) ? [pick, ...candidates.filter((c) => c !== pick)] : candidates;
}

export async function deepEnrichLead(
  lead: Partial<GoogleMapsLead> & { title: string; web_site?: string },
  options: EnrichOptions = {},
  ask: JevAsk = jevAsk
): Promise<EnrichedLeadResult> {
  const mode = options.mode || "fast";
  const linkFormat = options.linkFormat || "references";
  const imageMode = options.imageMode || "alt_only";
  const crawlContactPages = options.crawlContactPages !== false;
  const startedAt = new Date().toISOString();
  const mapsEmails = cleanEmails(lead.emails || []);

  const result: EnrichedLeadResult = {
    title: lead.title,
    category: lead.category,
    address: lead.address,
    phone: lead.phone,
    whatsapp: lead.whatsapp_link,
    website: lead.web_site,
    rating: lead.review_rating,
    reviews: lead.review_count,
    latitude: lead.latitude,
    longitude: lead.longitude,
    // Maps emails go through the same cleaning as site emails (lowercase,
    // placeholders, asset names) so "Contato@X.com" and "contato@x.com" merge.
    emails: mapsEmails,
    socialLinks: {},
    additionalPhones: [],
    decisionMakers: [],
    markdownSummary: "",
    estimatedTokens: 0,
    sourcePagesCrawled: [],
    enrichmentSuccess: false,
    cnpjFromSite: [],
    evidence: mapsEvidence(lead, mapsEmails, startedAt),
  };

  // The structured country from Maps decides how national numbers are read.
  const region = countryToRegion(lead.complete_address?.country) || "BR";

  // Phones are deduplicated by E.164, starting with the Maps listing phone.
  const phoneKeys = new Set<string>();
  type Source = { source_url: string; observed_at: string };
  const addPhone = (e164: string, formatted: string, src: Source) => {
    if (phoneKeys.has(e164)) return;
    phoneKeys.add(e164);
    result.additionalPhones.push(formatted);
    result.evidence.push({ type: "phone", value: formatted, e164, source_url: src.source_url, observed_at: src.observed_at });
  };

  if (lead.phone) {
    const main = normalizePhone(lead.phone, { defaultRegion: region, context: "maps" });
    if (main && main.valid) phoneKeys.add(main.e164);
  }

  const addEmails = (emails: Iterable<string>, src: Source) => {
    for (const em of cleanEmails(emails)) {
      if (result.emails.includes(em)) continue;
      result.emails.push(em);
      result.evidence.push({ type: "email", value: em, source_url: src.source_url, observed_at: src.observed_at });
    }
  };

  if (!lead.web_site || !lead.web_site.startsWith("http")) {
    result.error = "Lead has no valid website to enrich.";
    result.status = "invalid_input";
    return result;
  }

  try {
    await validateTargetUrl(lead.web_site);
  } catch (secErr: any) {
    // validateTargetUrl also resolves DNS: a dead domain is not a policy block.
    result.status = classifyFailure(secErr);
    const policy = result.status === "blocked_private" || result.status === "invalid_input";
    result.error = `${policy ? "Website blocked by security policy" : "Website unreachable"}: ${secErr?.message}`;
    return result;
  }

  try {
    // 1. Fetch the home page once. The markdown cache only saves the
    //    Readability/Turndown pass: contacts need the raw html either way.
    const cacheKey = buildCacheKey({
      url: lead.web_site,
      mode,
      linkFormat,
      imageMode,
    });
    const cached = getCachedPageEntry(cacheKey);
    let homeMarkdown = cached?.content ?? null;
    // Values read from the markdown are as old as the markdown.
    let markdownObservedAt = cached ? new Date(cached.timestamp).toISOString() : startedAt;

    // Raw html feeds contact extraction (and the markdown on a cache miss).
    // On a deep-mode cache hit skip the browser: extractContacts fetches the
    // home page itself with a plain request.
    let home: Awaited<ReturnType<typeof fetchHome>> | undefined;
    let homeFetchedAt: string | undefined;
    if (!homeMarkdown || mode === "fast") {
      try {
        home = await fetchHome(lead.web_site, mode);
        homeFetchedAt = new Date().toISOString();
        if (!homeMarkdown) markdownObservedAt = homeFetchedAt;
      } catch (fetchErr) {
        // With cached markdown we can still summarize; without it there is nothing to enrich.
        if (!homeMarkdown) throw fetchErr;
      }
    }

    if (!homeMarkdown && home) {
      // Contacts come from the raw html below; a page the markdown pipeline
      // cannot convert must not cost us its emails and phones.
      try {
        homeMarkdown = processHtmlToMarkdown(home.html, { url: home.finalUrl, linkFormat, imageMode });
        setCachedPage(cacheKey, homeMarkdown);
      } catch (convErr: any) {
        result.warnings = [`HTML could not be converted to markdown: ${convErr?.message}`];
      }
    }
    homeMarkdown = homeMarkdown || "";

    result.sourcePagesCrawled.push(lead.web_site);
    result.enrichedFromUrl = lead.web_site;

    // 2. Contacts from the RAW html, not from `homeMarkdown`: the markdown
    //    pipeline strips <nav>/<footer> as boilerplate, which is exactly where
    //    most companies put the contact email, phones, CNPJ and social links.
    let contacts: Awaited<ReturnType<typeof extractContacts>> | null = null;
    try {
      contacts = await extractContacts({
        url: lead.web_site,
        html: home?.html,
        htmlUrl: home?.finalUrl,
        observedAt: homeFetchedAt,
        deepScan: crawlContactPages,
        defaultRegion: region,
      });
    } catch {
      /* contact extraction is best-effort; markdown fallbacks below still run */
    }

    if (contacts) {
      for (const ev of contacts.evidence) if (ev.type === "email") addEmails([ev.value], ev);
      const { instagram, linkedin, facebook, youtube, twitter } = contacts.socials;
      result.socialLinks.instagram = instagram;
      result.socialLinks.linkedin = linkedin;
      result.socialLinks.facebook = facebook;
      result.socialLinks.youtube = youtube;
      result.socialLinks.twitter = twitter;
      for (const ev of contacts.evidence) if (ev.type === "phone" && ev.e164) addPhone(ev.e164, ev.value, ev);
      for (const page of contacts.contactPagesScanned) {
        if (!result.sourcePagesCrawled.includes(page)) result.sourcePagesCrawled.push(page);
      }
      if (!result.whatsapp && contacts.whatsapps.length > 0) {
        result.whatsapp = `https://wa.me/${contacts.whatsapps[0]}`;
      }
      result.cnpjFromSite = contacts.cnpjs || [];
    }

    // 3. Markdown scan as a fallback for pages whose contact data survived
    //    pruning, or when only the cached markdown is available.
    const homeSource: Source = { source_url: lead.web_site, observed_at: markdownObservedAt };
    addEmails(findEmails(homeMarkdown), homeSource);

    // 4. Extract social links
    const socialMatches = homeMarkdown.match(/https?:\/\/(?:www\.)?(instagram|linkedin|facebook|youtube|twitter|x)\.com\/[a-zA-Z0-9._-]+/gi) || [];
    for (const sm of socialMatches) {
      const lower = sm.toLowerCase();
      if (lower.includes("instagram.com") && !result.socialLinks.instagram) {
        result.socialLinks.instagram = sm;
      } else if (lower.includes("linkedin.com") && !result.socialLinks.linkedin) {
        result.socialLinks.linkedin = sm;
      } else if (lower.includes("facebook.com") && !result.socialLinks.facebook) {
        result.socialLinks.facebook = sm;
      } else if (lower.includes("youtube.com") && !result.socialLinks.youtube) {
        result.socialLinks.youtube = sm;
      } else if ((lower.includes("twitter.com") || lower.includes("x.com")) && !result.socialLinks.twitter) {
        result.socialLinks.twitter = sm;
      }
    }

    // 5. Phones still in the markdown, deduplicated by E.164 against Maps and
    //    the html scan. The phone module rejects CPF/CNPJ/CEP/ids.
    for (const p of findPhones(homeMarkdown, { defaultRegion: region })) {
      addPhone(p.e164, p.country === region ? p.national : p.international, homeSource);
    }

    // 6. Contact page fallback, only when extractContacts could not run its
    //    own subpage scan (it already visits /contato, /fale-conosco, ...).
    if (crawlContactPages && !contacts && result.emails.length === 0) {
      const contactUrlMatch = homeMarkdown.match(/https?:\/\/[^\s\)\"\'\]]+(?:contact|contato|fale-conosco|about|quem-somos)[^\s\)\"\'\]]*/i);
      const contactUrl = contactUrlMatch?.[0];
      if (contactUrl && contactUrl !== lead.web_site && !result.sourcePagesCrawled.includes(contactUrl)) {
        try {
          await validateTargetUrl(contactUrl);
          const contactHtml = await fetchRawHtml(contactUrl, "fast", { maxRetries: 1 });
          const contactSource: Source = { source_url: contactUrl, observed_at: new Date().toISOString() };
          result.sourcePagesCrawled.push(contactUrl);
          const contactMd = processHtmlToMarkdown(contactHtml, { url: contactUrl, linkFormat, imageMode });
          addEmails(findEmails(contactMd), contactSource);
        } catch {
          /* non-critical contact page crawl failure */
        }
      }
    }

    // 7. Decision makers: a recall-tuned regex finds candidates, Jev (when
    //    configured) picks the one who runs the business or drops them all.
    result.decisionMakers = await pickDecisionMaker(findPersonCandidates(homeMarkdown), homeMarkdown, result, ask);

    // 8. Build ultra-compact LLM summary (< 300 tokens)
    const summaryLines: string[] = [
      `### ${result.title}`,
      `- **Categoria/Nicho:** ${result.category || "Não informado"}`,
      `- **Localização:** ${result.address || "Não informada"}`,
      result.phone ? `- **Telefone Comercial:** ${result.phone}` : "",
      result.whatsapp ? `- **WhatsApp:** ${result.whatsapp}` : "",
      result.emails.length > 0 ? `- **E-mails Encontrados:** ${result.emails.join(", ")}` : "",
      result.cnpjFromSite && result.cnpjFromSite.length > 0
        ? `- **CNPJ (site):** ${result.cnpjFromSite.map(formatCnpj).join(", ")}`
        : "",
      result.decisionMakers.length > 0 ? `- **Responsáveis/Corpo Técnico:** ${result.decisionMakers.join(", ")}` : "",
      result.socialLinks.instagram ? `- **Instagram:** ${result.socialLinks.instagram}` : "",
      result.socialLinks.linkedin ? `- **LinkedIn:** ${result.socialLinks.linkedin}` : "",
      result.socialLinks.twitter ? `- **Twitter/X:** ${result.socialLinks.twitter}` : "",
      `\n**Resumo do Conteúdo Web:**`,
      homeMarkdown.slice(0, 1000).replace(/\n{2,}/g, "\n").trim(),
    ].filter(Boolean);

    result.markdownSummary = summaryLines.join("\n");
    result.estimatedTokens = Math.ceil(result.markdownSummary.length / 4);
    result.enrichmentSuccess = true;
  } catch (err: any) {
    result.error = `Failed to enrich lead via LookaCrawler: ${err?.message}`;
    result.status = classifyFailure(err);
  }

  return result;
}
