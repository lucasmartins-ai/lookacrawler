import { describe, expect, test } from "bun:test";
import {
  CH_BASE,
  companyKey,
  displayName,
  namesOverlap,
  findCompanyLeaders,
  normalizeUkNumber,
  parseChOfficers,
  parseChSearch,
  parseReceita,
  ukDate,
  type FetchText,
} from "./company-leaders.js";

// Synthetic markup shaped like the Companies House public pages (checked 2026-12-04). Fictional companies only.
function chSearchHtml(rows: { number: string; name: string; meta: string; address: string }[]): string {
  if (!rows.length) return `<h2 id="no-results-heading">No results found</h2>`;
  return `<ul id="results" class="results-list">${rows
    .map(
      (r) => `<li class="type-company"><h3><a class="govuk-link" href="/company/${r.number}"
       onclick="x" title="View company">
       ${r.name}
       </a></h3>
       <p class="meta crumbtrail"> ${r.meta} </p>
       <p>${r.address}</p></li>`
    )
    .join("")}</ul>`;
}

function chOfficersHtml(officers: { name: string; status: string; role: string; appointed?: string; nationality?: string }[], totals?: string): string {
  return `<h1 class="heading-xlarge">ACME</h1>${totals ? `<h2>${totals}</h2>` : ""}<div class="appointments-list">${officers
    .map(
      (o, k) => `<div class="appointment-${k + 1}"><h2 class="heading-medium"><span id="officer-name-${k + 1}">
      <a class="govuk-link" href="/officers/x/appointments">${o.name}</a></span></h2>
      <dl><dt>Role <span id="officer-status-tag-${k + 1}" class="status-tag font-xsmall">${o.status}</span></dt>
      <dd id="officer-role-${k + 1}" class="data">
        ${o.role}
      </dd></dl>
      ${o.appointed ? `<dl><dt>Appointed on</dt><dd id="officer-appointed-on-${k + 1}" class="data">
        ${o.appointed}
      </dd></dl>` : ""}
      ${o.nationality ? `<dd class="data" id="officer-nationality-${k + 1}">${o.nationality}</dd>` : ""}
      </div>`
    )
    .join("")}</div>`;
}

/** Fake fetcher: url -> body, or an Error to throw. Records every call. */
function fakeFetch(routes: Record<string, string | Error>): FetchText & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    const hit = routes[url];
    if (hit === undefined) throw new Error("HTTP 404: Not Found");
    if (hit instanceof Error) throw hit;
    return hit;
  }) as FetchText & { calls: string[] };
  fn.calls = calls;
  return fn;
}

const search = (q: string) => `${CH_BASE}/search/companies?q=${encodeURIComponent(q)}`;
const officersUrl = (n: string) => `${CH_BASE}/company/${n}/officers`;
const opts = (fetchText: FetchText) => ({ fetchText, chGapMs: 0, now: () => new Date("2026-12-04T12:00:00Z") });

describe("helpers", () => {
  test("company numbers are padded to 8 and validated", () => {
    expect(normalizeUkNumber("1234567")).toBe("01234567");
    expect(normalizeUkNumber("sc123456")).toBe("SC123456");
    expect(normalizeUkNumber("123")).toBeNull();
    expect(normalizeUkNumber("123456789")).toBeNull();
  });

  test("company keys drop the legal suffix, 'the' and punctuation", () => {
    expect(companyKey("The Acme Widgets Ltd.")).toBe("acme widgets");
    expect(companyKey("ACME & SONS LIMITED")).toBe("acme and sons");
    expect(companyKey("Acme Widgets Co")).toBe("acme widgets company");
  });

  test("display names put given names first", () => {
    expect(displayName("DOE, Jane Mary", "person")).toBe("Jane Mary Doe");
    expect(displayName("O'NEILL, Sean", "person")).toBe("Sean O'Neill");
    expect(displayName("MARIA DA SILVA SANTOS", "person")).toBe("Maria da Silva Santos");
    expect(displayName("ACME SECRETARIES LIMITED", "corporate")).toBe("ACME SECRETARIES LIMITED");
    expect(displayName("DOE, Jane Mary, Dr", "person")).toBe("Jane Mary Doe");
    expect(displayName("ROE, Dr Richard", "person")).toBe("Richard Roe");
    expect(displayName("MADONNA", "person")).toBe("Madonna");
  });

  test("UK dates become ISO", () => {
    expect(ukDate("3 March 2021")).toBe("2021-03-03");
    expect(ukDate("not a date")).toBeUndefined();
  });
});

describe("parsers", () => {
  test("search rows, and an unrecognised page throws instead of reading as 'no company'", () => {
    const rows = parseChSearch(chSearchHtml([{ number: "01234567", name: "ACME WIDGETS LTD", meta: "01234567 - Incorporated on 1 May 2010", address: "1 High St, Bristol, BS1 1AA" }]));
    expect(rows).toEqual([{ number: "01234567", name: "ACME WIDGETS LTD", meta: "01234567 - Incorporated on 1 May 2010", address: "1 High St, Bristol, BS1 1AA" }]);
    expect(parseChSearch(chSearchHtml([]))).toEqual([]);
    expect(() => parseChSearch("<html>Too many requests</html>")).toThrow();
  });

  test("officers: only active ones, people before corporate, directors before secretaries", () => {
    const html = chOfficersHtml([
      { name: "ACME SECRETARIES LIMITED", status: "Active", role: "Corporate Secretary", appointed: "1 May 2010" },
      { name: "ROE, Richard", status: "Active", role: "Secretary", appointed: "2 June 2015" },
      { name: "DOE, Jane Mary", status: "Active", role: "Director", appointed: "1 May 2010", nationality: "British" },
      { name: "SMITH, John", status: "Resigned", role: "Director", appointed: "1 May 2010" },
    ]);
    const { leaders } = parseChOfficers(html, officersUrl("01234567"), "2026-12-04T12:00:00.000Z");
    expect(leaders.map((l) => [l.display_name, l.role, l.kind])).toEqual([
      ["Jane Mary Doe", "Director", "person"],
      ["Richard Roe", "Secretary", "person"],
      ["ACME SECRETARIES LIMITED", "Corporate Secretary", "corporate"],
    ]);
    expect(leaders[0]).toMatchObject({ appointed_on: "2010-05-01", nationality: "British", source: "companies_house" });
  });

  test("officers: a person holding two roles is listed once, under the higher one", () => {
    const html = chOfficersHtml([
      { name: "GLOVER, Georgia", status: "Active", role: "Secretary", appointed: "1 May 2010" },
      { name: "GLOVER, Georgia", status: "Active", role: "Director", appointed: "1 May 2010" },
      { name: "GLOVER, Simon", status: "Active", role: "Director", appointed: "2 May 2010" },
    ]);
    const { leaders } = parseChOfficers(html, "u", "t");
    expect(leaders.map((l) => [l.display_name, l.role])).toEqual([
      ["Georgia Glover", "Director"],
      ["Simon Glover", "Director"],
    ]);
  });

  test("officers on later pages are flagged, not silently dropped", () => {
    const html = chOfficersHtml([{ name: "DOE, Jane", status: "Active", role: "Director" }], "40 officers / 20 resignations");
    expect(parseChOfficers(html, "u", "t").warnings[0]).toContain("19 more active officer");
  });

  test("Receita QSA keeps name, qualification and entry date only", () => {
    const { company, leaders, warnings } = parseReceita(
      {
        razao_social: "ACME COMERCIO LTDA",
        nome_fantasia: "ACME",
        descricao_situacao_cadastral: "ATIVA",
        municipio: "CURITIBA",
        uf: "PR",
        qsa: [
          { nome_socio: "MARIA DA SILVA", qualificacao_socio: "Sócio", data_entrada_sociedade: "2019-01-02", identificador_de_socio: 2 },
          { nome_socio: "JOAO PEREIRA", qualificacao_socio: "Sócio-Administrador", data_entrada_sociedade: "2020-03-04", identificador_de_socio: 2 },
        ],
      },
      "11222333000181",
      "brasilapi",
      "https://brasilapi.com.br/api/cnpj/v1/11222333000181",
      "t"
    );
    expect(company).toMatchObject({ name: "ACME COMERCIO LTDA", status: "ativa", trade_name: "ACME", address: "CURITIBA - PR" });
    expect(leaders.map((l) => [l.display_name, l.role])).toEqual([
      ["Joao Pereira", "Sócio-Administrador"],
      ["Maria da Silva", "Sócio"],
    ]);
    expect(Object.keys(leaders[0]).sort()).toEqual(["appointed_on", "display_name", "kind", "name", "observed_at", "role", "source", "source_url"]);
    expect(warnings).toEqual([]);
  });

  test("an empresário individual (MEI) has no QSA: the owner comes from the razão social", () => {
    const { leaders, warnings } = parseReceita(
      { razao_social: "11.222.333 MARIA DA SILVA", natureza_juridica: "Empresário (Individual)", descricao_situacao_cadastral: "ATIVA", qsa: [] },
      "11222333000181", "minhareceita", "u", "t"
    );
    expect(leaders.map((l) => [l.display_name, l.role])).toEqual([["Maria da Silva", "Empresário individual"]]);
    expect(warnings[0]).toContain("empresário individual");
  });
});

test("an EIRELI with an empty QSA is not read as a person", () => {
  const { leaders } = parseReceita(
    { razao_social: "JOAO SILVA EIRELI", natureza_juridica: "Empresa Individual de Responsabilidade Limitada (de Natureza Empresária)", descricao_situacao_cadastral: "ATIVA", qsa: [] },
    "11222333000181", "brasilapi", "u", "t"
  );
  expect(leaders).toEqual([]);
});

describe("findCompanyLeaders", () => {
  const acme = { number: "01234567", name: "ACME WIDGETS LTD", meta: "01234567 - Incorporated on 1 May 2010", address: "1 High St, Bristol, BS1 1AA" };
  const director = chOfficersHtml([{ name: "DOE, Jane", status: "Active", role: "Director", appointed: "1 May 2010" }]);

  test("a number printed on the company site confirms the record", async () => {
    const f = fakeFetch({
      "https://acme.example/": "<footer>Acme Widgets Ltd. Registered in England, company number 1234567.</footer>",
      [search("01234567")]: chSearchHtml([acme]),
      [officersUrl("01234567")]: director,
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets", site: "acme.example", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: true, match: "registry_number", company: { number: "01234567", status: "active" } });
    expect(r.leaders[0]).toMatchObject({ display_name: "Jane Doe", role: "Director", source_url: officersUrl("01234567") });
  });

  test("a group page with the parent's number first: the number named like the company wins", async () => {
    const parent = { number: "07654321", name: "WIDGET GROUP HOLDINGS LIMITED", meta: "07654321 - Incorporated on 1 May 2001", address: "1 Tower, London, EC1A 1AA" };
    const f = fakeFetch({
      "https://acme.example/": "<footer>Widget Group Holdings Ltd, company number 07654321. Acme Widgets Ltd, company number 01234567.</footer>",
      [search("07654321")]: chSearchHtml([parent]),
      [search("01234567")]: chSearchHtml([acme]),
      [officersUrl("01234567")]: director,
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets", site: "acme.example", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: true, company: { number: "01234567" } });
  });

  test("several numbers on the site and none named like the company: returned, not confirmed", async () => {
    const parent = { number: "07654321", name: "WIDGET GROUP HOLDINGS LIMITED", meta: "07654321 - Incorporated on 1 May 2001", address: "1 Tower, London, EC1A 1AA" };
    const sister = { ...parent, number: "05555555", name: "WIDGET GROUP SERVICES LIMITED" };
    const f = fakeFetch({
      "https://acme.example/": "<footer>Company number 07654321. Company number 05555555.</footer>",
      [search("07654321")]: chSearchHtml([parent]),
      [search("05555555")]: chSearchHtml([sister]),
      [officersUrl("07654321")]: director,
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets", site: "acme.example", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: false, match: "registry_number", company: { number: "07654321" } });
    expect(r.warnings.join(" ")).toContain("not confirmed");
  });

  test("a professional registration number that lands on an unrelated company is not confirmed", async () => {
    const unrelated = { number: "00123456", name: "ZEPHYR ENGINEERING LIMITED", meta: "00123456 - Incorporated on 1 May 1970", address: "5 Mill Ln, Hull, HU1 1AA" };
    const f = fakeFetch({
      "https://smiledental.example/": "<footer>Dr A Smith, GDC registration number 123456.</footer>",
      [search("00123456")]: chSearchHtml([unrelated]),
      [officersUrl("00123456")]: director,
      [search("smile dental")]: chSearchHtml([]),
    });
    const r = await findCompanyLeaders({ name: "Smile Dental", site: "smiledental.example", country: "UK" }, opts(f));
    expect(r).toMatchObject({ confirmed: false, company: { number: "00123456" } });
  });

  test("a trading name keeps the confirmation when the register name shares its distinctive word", async () => {
    const legal = { number: "04000001", name: "BRAMBLE COMMUNICATIONS GROUP LIMITED", meta: "04000001 - Incorporated on 1 May 2001", address: "1 Mill, Huddersfield, HD1 1AA" };
    const f = fakeFetch({
      "https://bramble.example/": "<footer>Registered in England, company number 04000001.</footer>",
      [search("04000001")]: chSearchHtml([legal]),
      [officersUrl("04000001")]: director,
    });
    const r = await findCompanyLeaders({ name: "Bramble Agency", site: "bramble.example", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: true, match: "registry_number" });
    expect(namesOverlap("BRAMBLE COMMUNICATIONS GROUP LIMITED", "Bramble Agency")).toBe(true);
    expect(namesOverlap("NORTHGATE HEALTHCARE LIMITED", "Willow Dental Care", "https://willowdental.example")).toBe(false);
    expect(namesOverlap("FASTLANE DRIVING SCHOOL LIMITED", "Sam Carter Fastlane Driving School", "http://www.fastlanedrivingschool.example/")).toBe(false);
  });

  test("two numbers on the site, only the parent's answers: not confirmed", async () => {
    const parent = { number: "07654321", name: "WIDGET GROUP HOLDINGS LIMITED", meta: "07654321 - Incorporated on 1 May 2001", address: "1 Tower, London, EC1A 1AA" };
    const f = fakeFetch({
      "https://acme.example/": "<footer>Company number 07654321. Company number 01234567.</footer>",
      [search("07654321")]: chSearchHtml([parent]),
      [search("01234567")]: new Error("HTTP 429: Too Many Requests"),
      [officersUrl("07654321")]: director,
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets", site: "acme.example", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: false, company: { number: "07654321" } });
  });

  test("a site number the register could not be asked about keeps 'not found' unproven", async () => {
    const f = fakeFetch({
      "https://acme.example/": "<footer>Acme Widgets Ltd, company number 01234567.</footer>",
      [search("01234567")]: new Error("HTTP 429: Too Many Requests"),
      [search("acme widgets")]: chSearchHtml([]),
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets", site: "acme.example", country: "UK" }, opts(f));
    expect(r.status).toBe("unavailable");
  });

  test("same name + registered postcode confirms; the postcode picks between namesakes", async () => {
    const other = { ...acme, number: "07654321", address: "9 Low Rd, Leeds, LS1 2BB" };
    const f = fakeFetch({
      [search("acme widgets")]: chSearchHtml([other, acme]),
      [officersUrl("01234567")]: director,
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets Ltd", country: "UK", postcode: "bs1 1aa" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: true, match: "name_and_postcode", company: { number: "01234567" } });
  });

  test("one exact name with nothing else tying it is returned but NOT confirmed", async () => {
    const f = fakeFetch({ [search("acme widgets")]: chSearchHtml([acme]), [officersUrl("01234567")]: director });
    const r = await findCompanyLeaders({ name: "Acme Widgets", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: false, match: "name_only" });
    expect(r.leaders).toHaveLength(1);
  });

  test("two live namesakes and no postcode is ambiguous, not a guess", async () => {
    const f = fakeFetch({ [search("acme widgets")]: chSearchHtml([acme, { ...acme, number: "07654321" }]) });
    const r = await findCompanyLeaders({ name: "Acme Widgets", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ambiguous", confirmed: false, leaders: [] });
  });

  test("dissolved namesakes are ignored", async () => {
    const f = fakeFetch({ [search("acme widgets")]: chSearchHtml([{ ...acme, meta: "01234567 - Dissolved on 1 May 2020" }]) });
    const r = await findCompanyLeaders({ name: "Acme Widgets", country: "UK" }, opts(f));
    expect(r.status).toBe("not_found");
  });

  test("a throttled register is 'unavailable', never 'not_found'", async () => {
    const f = fakeFetch({ [search("acme widgets")]: "<html>Too many requests</html>" });
    const r = await findCompanyLeaders({ name: "Acme Widgets", country: "UK" }, opts(f));
    expect(r.status).toBe("unavailable");
    expect(r.attempts[0]).toMatchObject({ source: "companies_house", ok: false });
  });

  test("BR: BrasilAPI fails, MinhaReceita answers, both attempts are kept", async () => {
    const cnpj = "11222333000181";
    const f = fakeFetch({
      [`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`]: new Error("HTTP 429: Too Many Requests"),
      [`https://minhareceita.org/${cnpj}`]: JSON.stringify({
        razao_social: "ACME COMERCIO LTDA",
        descricao_situacao_cadastral: "ATIVA",
        qsa: [{ nome_socio: "MARIA DA SILVA", qualificacao_socio: "Sócio-Administrador", identificador_de_socio: 2 }],
      }),
    });
    const r = await findCompanyLeaders({ cnpj: "11.222.333/0001-81" }, opts(f));
    expect(r).toMatchObject({ country: "BR", status: "ok", confirmed: true, match: "registry_number" });
    expect(r.leaders[0]).toMatchObject({ display_name: "Maria da Silva", source: "minhareceita" });
    expect(r.attempts.map((a) => [a.source, a.ok])).toEqual([["brasilapi", false], ["minhareceita", true]]);
  });

  test("BR: the CNPJ printed on the site is used", async () => {
    const cnpj = "11222333000181";
    const f = fakeFetch({
      "https://acme.example.br/": "<footer>ACME COMERCIO LTDA - CNPJ 11.222.333/0001-81</footer>",
      [`https://brasilapi.com.br/api/cnpj/v1/${cnpj}`]: JSON.stringify({ razao_social: "ACME COMERCIO LTDA", descricao_situacao_cadastral: "ATIVA", qsa: [{ nome_socio: "JOAO PEREIRA", qualificacao_socio: "Sócio-Administrador" }] }),
    });
    const r = await findCompanyLeaders({ site: "https://acme.example.br/" }, opts(f));
    expect(r).toMatchObject({ country: "BR", confirmed: true });
    expect(r.leaders[0].display_name).toBe("Joao Pereira");
  });

  test("an invalid CNPJ is refused before any call", async () => {
    const f = fakeFetch({});
    const r = await findCompanyLeaders({ cnpj: "11.222.333/0001-82" }, opts(f));
    expect(r.status).toBe("invalid_input");
    expect(f.calls).toEqual([]);
  });

  test("no register record: site names come back flagged site_only, not confirmed", async () => {
    const f = fakeFetch({
      "https://acme.example/": "<p>Founder: Jane Doe started Acme in 2012.</p>",
      [search("acme widgets")]: chSearchHtml([]),
    });
    const r = await findCompanyLeaders({ name: "Acme Widgets", site: "https://acme.example/", country: "UK" }, opts(f));
    expect(r).toMatchObject({ status: "ok", confirmed: false, match: "site_only" });
    expect(r.leaders[0]).toMatchObject({ name: "Jane Doe", source: "site" });
  });

  test("unknown or unsupported country is an input error", async () => {
    expect((await findCompanyLeaders({ name: "Acme" }, opts(fakeFetch({})))).status).toBe("invalid_input");
    expect((await findCompanyLeaders({ name: "Acme", country: "FR" }, opts(fakeFetch({})))).status).toBe("unsupported_country");
  });
});
