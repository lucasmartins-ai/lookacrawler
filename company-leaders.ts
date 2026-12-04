/**
 * Who runs this company, read from the official register instead of a page about it.
 *
 * UK: Companies House public register (search + officers pages, no API key).
 * BR: Receita Federal QSA through BrasilAPI, then MinhaReceita when it fails.
 * The company's own site is read once to find the number/CNPJ/postcode it prints,
 * and as the last source of names when no register answers.
 *
 * Every result says how the register record was tied to the input (`match`) and
 * whether that tie is strong enough to use (`confirmed`), and keeps one attempt
 * per source with its error, so a caller can see what failed and why.
 */
import { fetchHtml } from "./extractor.js";
import { findPersonCandidates } from "./enrichment-bridge.js";
import { extractCnpjs, formatCnpj, isValidCnpj, normalizeCnpj } from "./quality/cnpj.js";

export type LeaderSource = "companies_house" | "brasilapi" | "minhareceita" | "site";
export type Country = "UK" | "BR";

export interface CompanyLeader {
  /** As printed by the source ("TAYLOR, Christopher Jon", "JOAO DA SILVA"). */
  name: string;
  /** Given names first, title case ("Christopher Jon Taylor", "Joao da Silva"). */
  display_name: string;
  /** A person, or a company sitting as officer / partner. */
  kind: "person" | "corporate";
  role: string;
  /** ISO date, when the source gives one. */
  appointed_on?: string;
  /** Companies House only. */
  nationality?: string;
  source: LeaderSource;
  source_url: string;
  observed_at: string;
}

export interface CompanyRecord {
  name: string;
  /** Companies House number or unmasked CNPJ. */
  number: string;
  /** "active", "dissolved", or the Receita status in lower case ("ativa", "baixada"). */
  status: string;
  address?: string;
  trade_name?: string;
  source_url: string;
}

/**
 * How the register record was tied to the input:
 * - registry_number: the company number or CNPJ came from the input or the company's own site
 * - name_and_postcode: same normalised name and the registered office has the business's postcode
 * - name_only: one live company has that exact name, nothing else ties it (not confirmed)
 * - site_only: no register record; names read from the company's own site (not confirmed)
 */
export type MatchKind = "registry_number" | "name_and_postcode" | "name_only" | "site_only";

export interface SourceAttempt {
  source: LeaderSource;
  url: string;
  ok: boolean;
  ms: number;
  error?: string;
}

export type LeadersStatus = "ok" | "not_found" | "ambiguous" | "unavailable" | "invalid_input" | "unsupported_country";

export interface CompanyLeadersResult {
  country?: Country;
  status: LeadersStatus;
  /** True only for registry_number and name_and_postcode: safe to address the leaders by name. */
  confirmed: boolean;
  match?: MatchKind;
  company?: CompanyRecord;
  leaders: CompanyLeader[];
  attempts: SourceAttempt[];
  warnings: string[];
}

export interface CompanyLeadersInput {
  name?: string;
  country?: string;
  /** Companies House number (6-8 digits or two letters + 6 digits). */
  number?: string;
  cnpj?: string;
  postcode?: string;
  /** The company's own website: read once for its number, CNPJ, postcode and names. */
  site?: string;
}

export type FetchText = (url: string, options?: { timeoutMs?: number; headers?: Record<string, string> }) => Promise<string>;

export interface CompanyLeadersOptions {
  fetchText?: FetchText;
  now?: () => Date;
  /** Gap between Companies House requests (default 600 ms, under its 2 req/s guidance). */
  chGapMs?: number;
  timeoutMs?: number;
}

export const CH_BASE = "https://find-and-update.company-information.service.gov.uk";
const BRASILAPI = "https://brasilapi.com.br/api/cnpj/v1/";
const MINHARECEITA = "https://minhareceita.org/";

const UK_NUMBER = /^(?:[A-Z]{2}\d{6}|\d{6,8})$/;
// "Company No: 12345678", "Registered in England ... number 01234567"; never a 9+ digit VAT/phone run.
const UK_NUMBER_ON_PAGE =
  /(?:company|registration|registered)\b[^0-9<>]{0,40}?(?<![A-Za-z0-9])([A-Z]{2}\d{6}|\d{6,8})(?!\d)/gi;
const UK_POSTCODE = /\b([A-Z]{1,2}\d[A-Z\d]?)\s*(\d[A-Z]{2})\b/g;
const CORPORATE = /\b(?:limited|ltd|llp|plc|lp|inc|corporation|nominees?|secretaries|services|holdings|trustees?)\b/i;
const MONTHS: Record<string, string> = {
  january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
  july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
};

/** Companies House numbers are 8 characters; sites often drop the leading zeros. */
export function normalizeUkNumber(raw: string): string | null {
  const n = (raw || "").toUpperCase().replace(/\s+/g, "");
  if (!UK_NUMBER.test(n)) return null;
  return /^\d+$/.test(n) ? n.padStart(8, "0") : n;
}

export function normalizePostcode(raw: string | undefined | null): string {
  return (raw || "").toUpperCase().replace(/\s+/g, "");
}

function postcodesIn(text: string): string[] {
  return [...text.toUpperCase().matchAll(UK_POSTCODE)].map((m) => m[1] + m[2]);
}

/** Lower case, "&" as "and", no Ltd/Limited/LLP/PLC/CIC, no leading "The", punctuation as spaces. */
export function companyKey(name: string): string {
  let n = decodeEntities(name || "").toLowerCase().replace(/&/g, " and ");
  n = n.replace(/\b(?:ltd|limited|llp|plc|cic)\b\.?/g, " ");
  n = n.replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
  return n.replace(/^the /, "").replace(/ co$/, " company");
}

/** The full name and the part before " - ", " | " or "(" ("Acme Ltd - Office Cleaning"). */
export function companyKeys(name: string): string[] {
  const head = (name || "").split(/\s+[-|–]\s+|\s*\(/)[0];
  return [...new Set([companyKey(name), companyKey(head)])].filter(Boolean);
}

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ");
}

function plainText(html: string): string {
  const noScripts = html.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, " ");
  return decodeEntities(noScripts.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

const TITLE_WORDS = "dr|mr|mrs|ms|miss|mx|prof|professor|sir|dame|lady|lord|rev|revd|reverend";
const TITLE = new RegExp(`^(?:${TITLE_WORDS})\\.?$`, "i");
const PARTICLES = new Set(["da", "de", "do", "das", "dos", "e", "van", "von", "der", "del", "di", "du", "la", "le"]);

function titleCase(s: string): string {
  return s
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((w, i) => (i > 0 && PARTICLES.has(w) ? w : w.replace(/(^|[-'])(\p{L})/gu, (_, sep, c) => sep + c.toUpperCase())))
    .join(" ");
}

/** "TAYLOR, Christopher Jon" -> "Christopher Jon Taylor"; "JOAO DA SILVA" -> "Joao da Silva". */
export function displayName(raw: string, kind: "person" | "corporate"): string {
  const name = raw.replace(/\s+/g, " ").trim();
  if (kind === "corporate") return name;
  // the register writes titles as an extra part or a leading word: "DOE, Jane Mary, Dr", "ROE, Dr Richard"
  const [surname, ...rest] = name.split(",").map((part) => part.trim());
  const given = rest
    .filter((part) => !TITLE.test(part))
    .join(" ")
    .replace(new RegExp(`^(?:${TITLE_WORDS})\\.?\\s+`, "i"), "");
  return titleCase(given ? `${given} ${surname}` : surname);
}

/** "14 April 2025" -> "2025-04-14". */
export function ukDate(raw: string): string | undefined {
  const m = /(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/.exec(raw || "");
  const month = m && MONTHS[m[2].toLowerCase()];
  return m && month ? `${m[3]}-${month}-${m[1].padStart(2, "0")}` : undefined;
}

// ----------------------------------------------------------------------------- Companies House

export interface ChSearchRow {
  number: string;
  name: string;
  meta: string;
  address: string;
}

/** Throws when the page is neither a result list nor "no results": "none" must not hide "not checked". */
export function parseChSearch(html: string): ChSearchRow[] {
  const isResults = html.includes('class="results-list"');
  if (!isResults && !html.includes("no-results-heading")) {
    throw new Error("Companies House search page not recognised (throttled or changed)");
  }
  const rx =
    /href="\/company\/([A-Z0-9]{8})"[^>]*>\s*([^<]+?)\s*<\/a>[\s\S]*?<p class="meta crumbtrail">\s*([^<]+?)\s*<\/p>\s*<p>([^<]*)<\/p>/g;
  const rows = [...html.matchAll(rx)].map((m) => ({
    number: m[1],
    name: decodeEntities(m[2]).trim(),
    meta: m[3].trim(),
    address: decodeEntities(m[4]).trim(),
  }));
  if (!rows.length && isResults && html.includes('href="/company/')) {
    throw new Error("Companies House results not parsed (markup changed)");
  }
  return rows;
}

function isDead(row: ChSearchRow): boolean {
  return /dissolved|liquidation|converted|closed/i.test(row.meta);
}

/** Active officers on the first officers page, in page order; warns when more active ones sit on later pages. */
export function parseChOfficers(
  html: string,
  sourceUrl: string,
  observedAt: string
): { leaders: CompanyLeader[]; warnings: string[] } {
  if (!/id="officer-name-\d+"/.test(html) && !/heading-xlarge/.test(html)) {
    throw new Error("Companies House officers page not recognised (throttled or changed)");
  }
  const indexes = [...new Set([...html.matchAll(/id="officer-name-(\d+)"/g)].map((m) => Number(m[1])))].sort((a, b) => a - b);
  const field = (name: string, i: number): string => {
    const m = new RegExp(`id="officer-${name}-${i}"[^>]*>\\s*(?:<a[^>]*>)?\\s*([^<]+?)\\s*<`).exec(html);
    return m ? decodeEntities(m[1]).trim() : "";
  };
  const leaders: CompanyLeader[] = [];
  for (const i of indexes) {
    if (field("status-tag", i).toLowerCase() !== "active") continue;
    const name = field("name", i);
    if (!name) continue;
    const kind = !name.includes(",") || CORPORATE.test(name) ? "corporate" : "person";
    leaders.push({
      name,
      display_name: displayName(name, kind),
      kind,
      role: field("role", i),
      appointed_on: ukDate(field("appointed-on", i)),
      nationality: field("nationality", i) || undefined,
      source: "companies_house",
      source_url: sourceUrl,
      observed_at: observedAt,
    });
  }
  const warnings: string[] = [];
  const totals = /(\d+)\s+officers?\s*\/\s*(\d+)\s+resignations?/i.exec(html);
  if (totals) {
    const active = Number(totals[1]) - Number(totals[2]);
    if (active > leaders.length) warnings.push(`${active - leaders.length} more active officer(s) on later pages, not read`);
  }
  return { leaders: rankLeaders(leaders), warnings };
}

const ROLE_RANK: [RegExp, number][] = [
  [/administrador|director|diretor|presidente|designated member|managing|owner|empres[aá]rio/i, 0],
  [/member|s[oó]cio/i, 1],
  [/secretary|procurador/i, 3],
];

function roleRank(role: string): number {
  for (const [rx, rank] of ROLE_RANK) if (rx.test(role)) return rank;
  return 2;
}

/** People before corporate officers, directors/administrators before partners before secretaries, oldest first. */
function rankLeaders(leaders: CompanyLeader[]): CompanyLeader[] {
  return leaders
    .map((l, i) => ({ l, i }))
    .sort((a, b) =>
      (a.l.kind === "corporate" ? 1 : 0) - (b.l.kind === "corporate" ? 1 : 0) ||
      roleRank(a.l.role) - roleRank(b.l.role) ||
      (a.l.appointed_on || "9999").localeCompare(b.l.appointed_on || "9999") ||
      a.i - b.i
    )
    .map(({ l }) => l)
    // one row per person: a director who is also the secretary keeps the higher role
    .filter((l, i, all) => all.findIndex((o) => o.kind === l.kind && o.display_name.toLowerCase() === l.display_name.toLowerCase()) === i);
}

// ----------------------------------------------------------------------------- Receita (QSA)

interface QsaPartner {
  nome_socio?: string;
  qualificacao_socio?: string;
  data_entrada_sociedade?: string;
  identificador_de_socio?: number;
}

interface ReceitaPayload {
  cnpj?: string;
  razao_social?: string;
  nome_fantasia?: string;
  descricao_situacao_cadastral?: string;
  situacao_cadastral?: string | number;
  natureza_juridica?: string;
  municipio?: string;
  uf?: string;
  qsa?: QsaPartner[];
}

/** Receita record to company + partners. Keeps name, qualification and entry date only (no age bracket, no masked CPF). */
export function parseReceita(
  data: ReceitaPayload,
  cnpj: string,
  source: "brasilapi" | "minhareceita",
  sourceUrl: string,
  observedAt: string
): { company: CompanyRecord; leaders: CompanyLeader[]; warnings: string[] } {
  if (!data || typeof data !== "object" || !data.razao_social) throw new Error(`${source}: no razao_social in the answer`);
  const status = String(data.descricao_situacao_cadastral || data.situacao_cadastral || "").toLowerCase();
  const company: CompanyRecord = {
    name: data.razao_social,
    number: cnpj,
    status,
    address: [data.municipio, data.uf].filter(Boolean).join(" - ") || undefined,
    trade_name: data.nome_fantasia || undefined,
    source_url: sourceUrl,
  };
  const warnings: string[] = [];
  const leaders: CompanyLeader[] = (data.qsa || [])
    .filter((p) => p.nome_socio)
    .map((p) => {
      const kind = p.identificador_de_socio === 1 ? "corporate" : "person";
      return {
        name: p.nome_socio!.trim(),
        display_name: displayName(p.nome_socio!, kind),
        kind,
        role: (p.qualificacao_socio || "Sócio").trim(),
        appointed_on: /^\d{4}-\d{2}-\d{2}$/.test(p.data_entrada_sociedade || "") ? p.data_entrada_sociedade : undefined,
        source,
        source_url: sourceUrl,
        observed_at: observedAt,
      } satisfies CompanyLeader;
    });
  // Empresário individual / MEI has no QSA: the owner's name is the razão social after the CNPJ root.
  if (!leaders.length && /empres[áa]rio/i.test(data.natureza_juridica || "")) {
    // MEI names come as "12.345.678 JOAO DA SILVA" (CNPJ root first) or "JOAO DA SILVA 12345678901" (CPF last)
    const owner = data.razao_social.replace(/^[\d.\s-]+/, "").replace(/[\d.\s-]+$/, "").trim();
    if (owner && !CORPORATE.test(owner)) {
      leaders.push({
        name: owner,
        display_name: displayName(owner, "person"),
        kind: "person",
        role: "Empresário individual",
        source,
        source_url: sourceUrl,
        observed_at: observedAt,
      });
      warnings.push("no QSA (empresário individual): owner read from the razão social");
    }
  }
  if (status && status !== "ativa" && status !== "2") warnings.push(`company status is "${status}" at the Receita`);
  return { company, leaders: rankLeaders(leaders), warnings };
}

// ----------------------------------------------------------------------------- orchestration

function inferCountry(input: CompanyLeadersInput, cnpj?: string): Country | "unknown" | "unsupported" {
  const c = (input.country || "").trim().toUpperCase();
  if (c) {
    if (["UK", "GB", "GBR", "UNITED KINGDOM", "ENGLAND", "SCOTLAND", "WALES", "NORTHERN IRELAND"].includes(c)) return "UK";
    if (["BR", "BRA", "BRAZIL", "BRASIL"].includes(c)) return "BR";
    return "unsupported";
  }
  if (cnpj) return "BR";
  if (input.number && normalizeUkNumber(input.number)) return "UK";
  if (input.postcode && postcodesIn(input.postcode).length) return "UK";
  try {
    const host = new URL(input.site || "").hostname;
    if (/\.br$/.test(host)) return "BR";
    if (/\.uk$/.test(host)) return "UK";
  } catch {
    /* no site */
  }
  return "unknown";
}

// words that tie nothing: sector, legal form, place of business
const GENERIC = new Set(("and company group holdings holding services service solutions international global trading enterprises " +
  "partners partnership associates dental dentistry dentist dentists care clinic clinics practice surgery centre center " +
  "health healthcare medical veterinary vets physio physiotherapy therapy therapies studio agency digital media marketing " +
  "design consulting consultancy management properties property investments england wales scotland london british united kingdom").split(" "));

function distinctiveWords(name: string): string[] {
  return companyKey(name).split(" ").filter((w) => w.length >= 4 && !GENERIC.has(w));
}

/**
 * Is the register name the same business under another form? It must share a distinctive word with the
 * name asked about or the site's host, and the name asked about may not carry distinctive words of its own
 * ("Sam Carter Fastlane Driving School" on the franchisor's site is a franchisee, not FASTLANE DRIVING SCHOOL LTD).
 */
export function namesOverlap(registerName: string, inputName?: string, site?: string): boolean {
  const theirs = new Set(distinctiveWords(registerName));
  const mine = distinctiveWords(inputName || "");
  let host = "";
  try {
    host = site ? new URL(site).hostname.replace(/^www\./, "").split(".")[0].replace(/[^a-z0-9]/gi, "").toLowerCase() : "";
  } catch {
    /* no host */
  }
  const shared = [...theirs].some((w) => mine.includes(w) || (host.length >= 4 && host.includes(w)));
  return shared && mine.every((w) => theirs.has(w));
}

function siteUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  const url = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    return new URL(url).toString();
  } catch {
    return undefined;
  }
}

/**
 * Find who runs a company. Never throws: failures land in `attempts`, `warnings` and `status`.
 */
export async function findCompanyLeaders(
  input: CompanyLeadersInput,
  options: CompanyLeadersOptions = {}
): Promise<CompanyLeadersResult> {
  const fetchText = options.fetchText || fetchHtml;
  const now = options.now || (() => new Date());
  const timeoutMs = options.timeoutMs || 15000;
  const chGapMs = options.chGapMs ?? 600;
  const attempts: SourceAttempt[] = [];
  const warnings: string[] = [];
  let lastCh = 0;

  const call = async (source: LeaderSource, url: string): Promise<string | null> => {
    if (source === "companies_house" && chGapMs > 0) {
      const wait = lastCh + chGapMs - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastCh = Date.now();
    }
    const t0 = Date.now();
    try {
      const headers = source === "brasilapi" || source === "minhareceita" ? { Accept: "application/json" } : undefined;
      const body = await fetchText(url, { timeoutMs, headers });
      attempts.push({ source, url, ok: true, ms: Date.now() - t0 });
      return body;
    } catch (err: any) {
      attempts.push({ source, url, ok: false, ms: Date.now() - t0, error: String(err?.message || err).slice(0, 200) });
      return null;
    }
  };
  const fail = (status: LeadersStatus, extra: Partial<CompanyLeadersResult> = {}): CompanyLeadersResult => ({
    status, confirmed: false, leaders: [], attempts, warnings, ...extra,
  });

  // 1. The company's own site: its number / CNPJ / postcode, and names as a last resort.
  const site = siteUrl(input.site);
  let siteText = "";
  if (input.site && !site) warnings.push("site is not a valid URL, ignored");
  if (site) {
    const html = await call("site", site);
    if (html) siteText = plainText(html);
  }

  let cnpj = input.cnpj ? normalizeCnpj(input.cnpj) : undefined;
  if (cnpj && !isValidCnpj(cnpj)) return fail("invalid_input", { warnings: [...warnings, `CNPJ ${input.cnpj} fails the check digits`] });
  if (!cnpj && siteText) {
    const found = extractCnpjs(siteText);
    if (found.length > 1) warnings.push(`site prints ${found.length} CNPJs, using the first`);
    cnpj = found[0];
  }

  const country = inferCountry(input, cnpj);
  if (country === "unsupported") return fail("unsupported_country", { warnings: [...warnings, `country "${input.country}" not supported (UK, BR)`] });
  if (country === "unknown") return fail("invalid_input", { warnings: [...warnings, "country unknown: pass country UK or BR, a CNPJ or a UK company number"] });

  const observedAt = now().toISOString();
  const siteFallback = (base: CompanyLeadersResult): CompanyLeadersResult => {
    if (!siteText || !site) return base;
    const names = findPersonCandidates(siteText);
    if (!names.length) return base;
    return {
      ...base,
      country,
      status: "ok",
      confirmed: false,
      match: "site_only",
      leaders: names.map((n) => ({
        name: n, display_name: n, kind: "person" as const, role: "named on the company site",
        source: "site" as const, source_url: site, observed_at: observedAt,
      })),
      warnings: [...base.warnings, "no register record: names read from the company site, not confirmed"],
    };
  };

  if (country === "BR") {
    if (!cnpj) return siteFallback(fail("not_found", { country, warnings: [...warnings, "no CNPJ given or printed on the site"] }));
    const sources: [("brasilapi" | "minhareceita"), string][] = [
      ["brasilapi", BRASILAPI + cnpj],
      ["minhareceita", MINHARECEITA + cnpj],
    ];
    let allMissing = true;
    for (const [source, url] of sources) {
      const body = await call(source, url);
      if (body === null) {
        if (!/HTTP 404/.test(attempts[attempts.length - 1].error || "")) allMissing = false;
        continue;
      }
      allMissing = false;
      try {
        const parsed = parseReceita(JSON.parse(body), cnpj, source, url, observedAt);
        return {
          country, status: "ok", confirmed: true, match: "registry_number",
          company: parsed.company, leaders: parsed.leaders, attempts, warnings: [...warnings, ...parsed.warnings],
        };
      } catch (err: any) {
        attempts[attempts.length - 1] = { ...attempts[attempts.length - 1], ok: false, error: String(err?.message || err).slice(0, 200) };
      }
    }
    return siteFallback(fail(allMissing ? "not_found" : "unavailable", {
      country, warnings: [...warnings, allMissing ? `CNPJ ${formatCnpj(cnpj)} not found at the Receita sources` : "Receita sources unavailable"],
    }));
  }

  // UK
  let number = input.number ? normalizeUkNumber(input.number) : null;
  if (input.number && !number) return fail("invalid_input", { country, warnings: [...warnings, `"${input.number}" is not a Companies House number`] });
  // a site number the register could not be asked about leaves "not found" unproven
  let siteNumberUnchecked = false;
  if (!number && siteText) {
    const printed = [...new Set([...siteText.matchAll(UK_NUMBER_ON_PAGE)].map((m) => normalizeUkNumber(m[1])).filter(Boolean))] as string[];
    const onSite = printed.slice(0, 3);
    if (printed.length > 1) warnings.push(`site prints ${printed.length} company numbers`);
    if (printed.length > onSite.length) {
      siteNumberUnchecked = true;
      warnings.push(`only the first ${onSite.length} were checked`);
    }
    const found: ChSearchRow[] = [];
    for (const n of onSite) {
      const rows = await search(n);
      if (rows === null) {
        siteNumberUnchecked = true;
        continue;
      }
      const row = rows.find((r) => r.number === n);
      if (row) found.push(row);
      else warnings.push(`company number ${n} printed on the site is not on the register`);
    }
    if (found.length) {
      const keys = input.name ? companyKeys(input.name) : [];
      const named = found.find((r) => keys.includes(companyKey(r.name)));
      if (named) return officers(named, "registry_number");
      if (input.name) warnings.push(`site's company number belongs to "${found[0].name}", not "${input.name}" (trading name?)`);
      // One number on a UK company's site is normally its own, but the pattern also catches professional and
      // charity registrations (GDC, RCVS, charity no.) that can land on an unrelated company. So a name that does
      // not match confirms only when the register name shares a distinctive word with the name or the domain,
      // and the company is live. Several numbers (a group page) with none named like the input never confirm:
      // counted on what the site prints, since a throttled second number could be the one asked about.
      const tied = printed.length === 1 && !isDead(found[0]) && namesOverlap(found[0].name, input.name, site);
      if (!tied) warnings.push("site's company number not tied to this name: not confirmed");
      return officers(found[0], "registry_number", tied);
    }
  }
  const postcode = normalizePostcode(input.postcode) || (siteText ? postcodesIn(siteText)[0] || "" : "");

  async function search(q: string): Promise<ChSearchRow[] | null> {
    const body = await call("companies_house", `${CH_BASE}/search/companies?q=${encodeURIComponent(q)}`);
    if (body === null) return null;
    try {
      return parseChSearch(body);
    } catch (err: any) {
      attempts[attempts.length - 1] = { ...attempts[attempts.length - 1], ok: false, error: String(err?.message || err) };
      return null;
    }
  }

  async function officers(row: ChSearchRow, match: MatchKind, tied = true): Promise<CompanyLeadersResult> {
    const url = `${CH_BASE}/company/${row.number}/officers`;
    const company: CompanyRecord = {
      name: row.name, number: row.number, status: isDead(row) ? "dissolved" : "active",
      address: row.address || undefined, source_url: `${CH_BASE}/company/${row.number}`,
    };
    const confirmed = tied && (match === "registry_number" || match === "name_and_postcode");
    const body = await call("companies_house", url);
    if (body === null) {
      return { country: "UK", status: "unavailable", confirmed, match, company, leaders: [], attempts,
        warnings: [...warnings, "company found, officers page unavailable"] };
    }
    try {
      const parsed = parseChOfficers(body, url, observedAt);
      const w = [...warnings, ...parsed.warnings];
      if (company.status !== "active") w.push("company is not live at Companies House");
      if (!parsed.leaders.length) w.push("no active officers listed");
      return { country: "UK", status: "ok", confirmed, match, company, leaders: parsed.leaders, attempts, warnings: w };
    } catch (err: any) {
      attempts[attempts.length - 1] = { ...attempts[attempts.length - 1], ok: false, error: String(err?.message || err) };
      return { country: "UK", status: "unavailable", confirmed, match, company, leaders: [], attempts,
        warnings: [...warnings, "company found, officers page not readable"] };
    }
  }

  if (number) {
    const rows = await search(number);
    if (rows === null) return fail("unavailable", { country: "UK" });
    const row = rows.find((r) => r.number === number);
    if (!row) return fail("not_found", { country: "UK", warnings: [...warnings, `company number ${number} not found`] });
    return officers(row, "registry_number");
  }
  if (!input.name) return siteFallback(fail("invalid_input", { country, warnings: [...warnings, "UK lookup needs a company name or number"] }));

  const keys = companyKeys(input.name);
  let checked = false;
  for (const q of [...keys].sort((a, b) => b.length - a.length)) {
    const rows = await search(q);
    if (rows === null) continue;
    checked = true;
    const exact = rows.filter((r) => keys.includes(companyKey(r.name)) && !isDead(r));
    if (!exact.length) continue;
    if (postcode) {
      const byPostcode = exact.filter((r) => postcodesIn(r.address).includes(postcode));
      if (byPostcode.length === 1) return officers(byPostcode[0], "name_and_postcode");
    }
    if (exact.length === 1) {
      if (postcode) warnings.push("registered office postcode differs from the business postcode (often an accountant's address)");
      return officers(exact[0], "name_only");
    }
    return siteFallback(fail("ambiguous", {
      country, warnings: [...warnings, `${exact.length} live companies named "${exact[0].name}"; pass the number or postcode`],
    }));
  }
  const missing = checked && !siteNumberUnchecked;
  return siteFallback(fail(missing ? "not_found" : "unavailable", {
    country, warnings: [...warnings, missing ? "no live company with that name on the register" : "Companies House unavailable"],
  }));
}
