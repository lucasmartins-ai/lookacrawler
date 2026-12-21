# SEO: technical and on-page audit

Spec for the `seo` module (Roadmap Phase 11). It crawls a site the way a
search engine's first pass sees it (raw HTML, no JavaScript) and reports what
blocks pages from being found, indexed or understood: status codes, redirect
chains, titles, meta descriptions, canonicals, hreflang pairs, internal links,
orphan pages, sitemap coverage and schema.org types. A second action reads
Core Web Vitals from the PageSpeed Insights API. The `seo` skill (Phase 13)
turns the report into actions.

## Goals

- Crawl one site through the shared crawl engine and keep, per page, the facts
  an SEO check needs. Raw HTML is dropped as soon as the page record is built.
- Report site-wide problems that a one-page audit cannot see: duplicate titles,
  broken internal links, orphan pages, hreflang pairs without a return link,
  sitemap entries that redirect or 404.
- Read Core Web Vitals for a URL from the PageSpeed Insights API, with the
  operator's own key when set.
- Move `competitor-intelligence.ts` off JSDOM onto the light parser and the
  shared head reader, with its JSON output unchanged.

Out of scope for Phase 11: rendering JavaScript (deep mode), keyword or ranking
data (Phase 12), a store that diffs runs, hreflang from HTTP `Link` headers or
sitemaps, gzipped sitemaps, any paid API, an LLM call.

## Decisions for Lucas

1. **Command surface.** Recommended: a new `seo` command and MCP tool, the same
   shape as `geo`:

   ```
   lookacrawler seo audit <url> [--max-pages N] [--max-depth N] [--include P] [--exclude P] [--ignore-robots] [--format md|json] [--limit N]
   lookacrawler seo vitals <url> [--strategy mobile|desktop] [--format md|json]
   ```

   `audit <url>` and the `audit_company_website` tool keep returning the same
   `SiteAudit` JSON, because `intel` and `growth-planner` consume it. Its help
   line points to `seo audit` for a whole site.

   The alternative is `audit <url> --crawl`. One command would then answer in
   two formats (JSON for one page, Markdown for a site), and the MCP side would
   need either a second tool or a `crawl` flag on `audit_company_website`.

2. **Core Web Vitals source.** The PageSpeed Insights getting-started page
   (read 2026-12-21) says Google plans to stop returning Chrome UX Report field
   data in that API, with no date given; Google points to the CrUX API instead.
   Recommended: build on PSI now, as the roadmap says. Every number is labelled
   field or lab, and a missing field block prints as "no field data in this
   response". A CrUX API adapter (POST `records:queryRecord`, same Google Cloud
   key with the Chrome UX Report API enabled) waits until PSI drops the data.
   It would need POST support in `fetchDocument`.

3. **Key variable.** `LOOKACRAWLER_PAGESPEED_KEY`. Without it the call goes out
   keyless: the PSI docs allow that and recommend a key for repeated automated
   queries.

4. **Page budget.** `--max-pages` defaults to 100, capped at 1,000; `--max-depth`
   defaults to 5.

## Commands and output

MCP: one tool, `seo`, input
`{ action: "audit" | "vitals", url, maxPages?, maxDepth?, include?, exclude?, ignoreRobots?, strategy?, format?, limit? }`.
Every input is a URL or a number: `seo` reads no local files, so there is no
path confinement to add for SSE.

`--format md` (the default) prints the Markdown report as plain text, on stdout
and as the MCP tool's text. `--format json` prints one minified envelope.
Failures print an envelope and exit 1:

```jsonc
{ "ok": true, "data": { ... } }                                        // audit or vitals, --format json
{ "ok": false, "status": "robots", "reason": "..." }                   // robots.txt disallows the start URL
{ "ok": false, "status": "robots_unreachable", "reason": "..." }       // robots.txt answered 429/5xx/timeout: nothing may be crawled
{ "ok": false, "status": "<FailureStatus>", "reason": "..." }          // start URL unusable: classifyFailure() vocabulary
```

A crawl that fetched the start page always returns a report, however many other
pages failed.

## Pipeline (`seo audit`)

1. **Resolve the start URL.** One fetch with redirect hops recorded, under the
   robots.txt of every origin it passes through (at most 4). The crawl scope is
   the final host, so `example.com` redirecting to `www.example.com` crawls
   `www.example.com`, and the hop is reported. A start that ends in a 404 or a
   vetoed hop resolves to that URL.
2. **robots.txt, once per origin.** One cache per audit. The crawl obeys the
   `lookacrawler` group, as `crawl` and `map` do. `--ignore-robots` skips the
   rules only on the start URL's host and its www twin; every other host is still
   asked, and the file is still read for its `Sitemap:` lines. The final origin's
   text is parsed again for `googlebot`, and the report lists discovered URLs that
   Googlebot may not fetch. Unreachable robots.txt (429, 5xx, timeout) disallows
   everything, per RFC 9309.
3. **Sitemaps.** `Sitemap:` lines from robots.txt, else `/sitemap.xml`. Each
   sitemap file, and each redirect hop on its way, is checked against its own
   host's robots.txt; a sitemap may redirect across 3 hosts (apex to www to a
   CDN). A `<sitemapindex>` is followed one level. Caps: 50 sitemap files, 50,000 URLs.
   Gzipped sitemaps are listed as not read. (`mapWebsite`'s `<loc>` regex treats
   index children as pages; `seo` has its own reader and `map` stays unchanged.)
4. **Crawl.** The queue, robots check, include/exclude filters, visited set and
   worker pool move out of `crawlWebsite` into `crawlPages(options, visit)` in
   `crawler.ts`. `crawlWebsite` becomes `crawlPages` plus the current Markdown
   visitor, with the same output. `seo` passes a raw-HTML visitor: one
   `fetchDocument` per page (fast mode, egress guard, per-host rate limit,
   redirect hops checked against robots.txt), one `parseLightDocument`, the page
   record, then the HTML is dropped. The visitor returns the page's links to the
   engine for queueing and records every link edge itself, so edges past the
   queue cap still count.
5. **Sitemap-only URLs.** Sitemap URLs on the crawl host that the link crawl
   never reached get the same visitor with the budget left over, in sitemap
   order. These are the orphan candidates.
6. **Verification fetches.** Canonical and hreflang targets that were not
   crawled (another host, or past the budget) are fetched once each, under their
   own origin's robots.txt, to learn their status, canonical and hreflang set.
   Cap: 50 per run.

   **Redirects off the host.** A crawled or verified page whose redirect leaves
   the host it was requested on is recorded with status `offsite` and the first
   off-host URL, and that URL is not fetched: the audit reads one host, and the
   other host's robots.txt was never asked. The Redirects section lists it; Status
   codes does not count it as failing; page checks never see another host's page.
7. **Checks and report.** Pure functions over the page records
   (`seo/checks.ts`), then `seo/report.ts`.

Nothing is stored. A report covers one run; diffing runs comes later with its
own tables. `LOOKACRAWLER_DB_PATH` is not written by `seo`.

## Page record

Built in `seo/page.ts` from one parse. Head fields and anchors are read before
`extractPageFromDocument` prunes nav, footer and form, because those hold most
internal links.

| Field | How |
|---|---|
| `url`, `finalUrl` | requested URL, URL after redirects |
| `status` | final HTTP status; 403/429/503 come back from `fetchDocument` as "Anti-Bot … HTTP Status NNN" and are parsed like `fetchRobotsTxt` does; else `timeout`, `blocked`, `robots`, `redirect_limit`, `offsite`, `error`. A non-HTML answer keeps its numeric status and has no HTML |
| `redirects` | hops `{url, status}` in order; `redirect_limit` when more than 5 |
| `noindex` | `meta[name=robots]` or `meta[name=googlebot]` contains `noindex`, or the `X-Robots-Tag` header does |
| `title`, `description` | text, whitespace collapsed; description stored up to 1,000 characters (a longer one reads "1000+"); report cells clip both to 100 |
| `canonicals` | every `link[rel=canonical]` href, resolved against the final URL |
| `hreflang` | `link[rel=alternate][hreflang]` pairs `{code, href}` from the head |
| `lang` | `<html lang>` |
| `h1` | count of `<h1>` in the full document |
| `schemaTypes`, `words` | from `extractPageFromDocument` (the GEO features pass) |
| `jsonLdErrors` | JSON-LD blocks that do not parse |
| `links` | internal link targets (deduplicated, capped at 1,000 per page) and counts of external links and links to another host variant |

"Internal" means the crawl host. A link to the same host without `www.`, or
over `http:` from an `https:` site, is a host variant: it costs a redirect and
is reported, not followed.

`fetchDocument` gets two additive changes, used only by `seo`: an `onRedirect`
callback per hop (it still fires when the chain ends in an error), and
`status` plus `headers` on the returned document. Existing callers see no
difference.

URLs are compared after one `normalizeUrl`: fragment dropped, scheme and host
lowercased, default port dropped, path and query kept as written. The same
function runs on link targets, sitemap entries, canonicals and hreflang
targets.

## Checks

Thresholds come from one place, shared with `audit`'s checklist: title 20–65
characters, description 70–165.

| Area | Reported |
|---|---|
| Status codes | count per status; non-200 pages with one page that links to them |
| Redirects | chains with their hops; chains of 2 or more hops; redirect limit hit; internal links that point at a redirect |
| Titles | missing; length outside 20–65; duplicates across indexable pages (case and whitespace folded) |
| Meta descriptions | missing; length outside 70–165; duplicates |
| H1 | missing; more than one |
| Canonicals | missing; several that disagree; pointing elsewhere; target not 200, redirecting, noindex or on another host |
| Indexability | noindex pages; URLs Googlebot may not fetch per robots.txt; noindex pages listed in a sitemap |
| hreflang | languages seen; invalid codes (syntax, and region `UK` where `GB` is meant); no self-reference; one code pointing at two URLs; missing return link (A names B, B does not name A); target not 200, redirecting, noindex or canonicalised elsewhere; `x-default` present or not |
| Internal links | pages with the fewest inbound links; broken links (source → target and status); links to host variants |
| Orphans | sitemap URLs on the crawl host with no inbound link from any crawled page, with their status when fetched |
| Sitemap coverage | URLs per sitemap; indexable crawled pages missing from every sitemap; sitemap URLs that redirect, fail, are noindex or name another canonical |
| Structured data | schema.org types with page counts; pages without JSON-LD; pages with unparsable JSON-LD |

**Truncated crawls.** Orphans, missing return links and coverage can only be
decided for pages that were fetched. When the budget ran out, the report says
so at the top, labels orphans "no link found from the N crawled pages", and
lists unfetched targets as "not checked", never as missing or broken.

## Report

Markdown by default; JSON carries the same tables, minified. Each table shows
`--limit` rows (default 15) and says how many more exist. URLs on the crawl
host print as their path; others as `host/path`, truncated to 80 characters
(`shortUrl` from `geo/report.ts`, moved to a shared helper).

1. **Scope.** Start URL and final URL, pages fetched, budget hit or not,
   robots.txt state, sitemaps read, duration.
2. **Summary.** One line per check: how many pages fail it.
3. One section per row of the Checks table, in that order. A section with
   nothing to report prints one line.

## Core Web Vitals (`seo vitals`)

- `GET https://pagespeedonline.googleapis.com/pagespeedonline/v5/runPagespeed`
  with `url`, `strategy` (default `mobile`: Google indexes mobile-first) and
  `category=PERFORMANCE`.
- Key from `LOOKACRAWLER_PAGESPEED_KEY`, sent in the `X-goog-api-key` header
  (Google Cloud API-key docs, read 2026-12-21) so it never sits in a URL. The PSI
  page itself only shows `?key=`, so the header form is checked against the real
  endpoint before the PR. The key never appears in output, errors or fixtures.
- Through `fetchDocument` (egress guard), timeout 60 s, `scanChallenge: false`:
  the PSI JSON carries a `captchaResult` field that the challenge scan would
  misread as a bot wall. The target URL passes `validateTargetUrl` first.
- Output: field data for the URL and the origin (`loadingExperience`,
  `originLoadingExperience`): p75 and category for LCP, INP, CLS, FCP and TTFB,
  and whether Google fell back to origin data. Lab data from
  `lighthouseResult`: performance score, LCP, CLS, Total Blocking Time, FCP,
  Speed Index, server response time; Lighthouse version and analysis time. INP
  exists only as field data; TBT is its lab stand-in, and the report says so.
- Errors: 400 means PSI could not load the page; 403 means the key is invalid or
  the API is not enabled for it; 429 means quota (set the key). Each maps to
  `{ok:false, status:"http_error", reason}` with that hint.

## Competitor intelligence off JSDOM

1. First, a characterization test: `auditHtml` JSON for the current test pages
   plus three more (contacts only in the footer, a booking iframe, a page
   without `<head>`) is committed as golden files.
2. `auditHtml` then parses once with `parseLightDocument`. Its checklist reads
   head fields through `readHead()` from `seo/page.ts` (the reader the site
   audit uses), contacts through `parseContactsFromDocument`, forms, booking
   links and images from the full document, all before any pruning.
3. The golden files must match byte for byte. `crawler.ts` and `contacts.ts`
   still use JSDOM, so `jsdom` stays a dependency, and no memory or speed claim
   is made without a measurement.

## Errors

- Invalid URL, private host, dead domain: the `classifyFailure` envelope before
  any crawl.
- robots.txt disallows the start URL: `robots`; unreachable robots.txt:
  `robots_unreachable`. Both name `--ignore-robots` for a site the operator owns.
- A page that fails is a record with its status. The visitor retries a 429 or
  5xx once, after one second; nothing loops.
- A sitemap that fails or is not XML: listed under Scope, the run continues.

## Privacy and security

- Every fetch goes through `fetchDocument`: `validateTargetUrl` on each hop,
  the egress guard, the response cap, the per-host rate limit.
- The crawl stays on one host. Verification fetches leave it only for canonical
  and hreflang targets the site itself names, capped at 50.
- The PageSpeed key is read from the environment, sent as a header, and kept
  out of logs, errors, reports and test fixtures; a test asserts it.
- Fixtures are synthetic; the repo ships no client site data.

## Rust

None in this phase. The page pass runs on `parseLightDocument`. When the GEO
`features.rs` accelerator lands (Phase 10, task 9) it serves this pass too,
with the TypeScript path as fallback. No speed claim without the benchmark.

## Testing

- `fixtures/seo/site.ts`: a synthetic site served by `Bun.serve` inside the test
  process, with `LOOKACRAWLER_ALLOW_LOCAL` set in-process as `crawler.test.ts`
  does. It covers: a start redirect to another origin (127.0.0.1 → localhost, standing in for apex→www), a 301→301→200 chain, a linked
  404, duplicate titles, a missing description, a canonical to another page, a
  noindex page listed in the sitemap, a pt-BR/en-GB pair with one return link
  missing, an invalid `en-UK` code, a sitemap index with an orphan page,
  JSON-LD with one broken block, and a nav-only link.
- Unit tests per module in `seo/*.test.ts`. `checks.ts` and `report.ts` run on
  hand-built records; report output is compared against golden Markdown.
  Regenerate with `SEO_UPDATE_GOLDEN=1 bun test seo/audit.test.ts`, then read
  the diff.
- `vitals.test.ts` injects the fetcher and reads a trimmed, synthetic PSI
  response, with and without field data; it asserts the key appears nowhere in
  output or errors.
- `crawler.test.ts`, `geo/*.test.ts` and `competitor-intelligence.test.ts`
  pass unchanged.
- CLI and MCP tests spawn the real entry points: usage errors, private-host
  refusal, one `seo audit` run against the fixture server with
  `LOOKACRAWLER_ALLOW_LOCAL` passed explicitly (never inherited), and `seo` in
  the MCP tool list.

## Implementation plan

1. **fetchDocument hooks.** `onRedirect` callback, `status` and `headers` on the
   result. Verify: a new extractor test on a local redirect chain ending in 200
   and in 404; existing extractor tests unchanged.
2. **Shared pass.** Export `extractPageFromDocument(doc, url)` and `blockText`
   from `geo/features.ts`; `extractPage` calls the first. Verify:
   `bun test geo/` green with no golden change.
3. **Crawl engine.** `crawlPages(options, visit)` in `crawler.ts`;
   `crawlWebsite` wraps it. Verify: `crawler.test.ts` green unmodified.
4. **Page record.** `seo/page.ts` with `readHead()` and `normalizeUrl`.
   Verify: `seo/page.test.ts` on fixture pages, links in nav and footer counted.
5. **Competitor intelligence.** Characterization golden files committed first,
   then the move. Verify: goldens match, `competitor-intelligence.test.ts` and
   the growth-planner tests green.
6. **Sitemaps.** `seo/sitemap.ts`: urlset, sitemapindex one level, caps.
   Verify: `seo/sitemap.test.ts`.
7. **Checks.** `seo/checks.ts`, pure. Verify: one test per row of the Checks
   table, plus the truncated-crawl labels.
8. **Report.** `seo/report.ts`, Markdown and JSON. Verify: golden tests.
9. **Audit run.** `seo/audit.ts`: start resolution, robots, sitemaps, crawl,
   sitemap-only pass, verification fetches. Verify: `seo/audit.test.ts`
   against the fixture site, every case in Testing found.
10. **Vitals.** `seo/vitals.ts`. Verify: `seo/vitals.test.ts`; one live call
    keyless, and one with the header key once Lucas sets it.
11. **CLI and MCP.** `seo audit|vitals` in `cli.ts` (new value flags added to
    `getPositionalArgs`), one `seo` tool in `index.ts`, help text, `audit`'s help
    line. Verify: spawned CLI tests, MCP test, the tool-name list in
    `cli-gtm-tools.test.ts`.
12. **Roadmap and README.** Phase 11 marked done with dates; README rewritten
    last. Verify: every number in the README reproduced by a command in the
    repo.
13. **Real run.** `seo audit` on a public site with `LOOKACRAWLER_DB_PATH` on a
    scratch file, then on LookADev and PetFoodFix when Lucas names the URLs.
    Success: the report runs to the end, the start redirect is followed, and
    every finding checked by hand on three pages matches.

Before the PR: `tsc --noEmit`, full `bun test`, `lkc verify --base origin/main`,
and the cross-model review on the code diff.

## Open questions

- Decisions 1 to 4 above.
- When PSI stops returning field data: the CrUX API adapter and POST support in
  `fetchDocument`.
- A store for run-over-run diffs (new 404s, lost pages), and reading hreflang
  from sitemaps and `Link` headers: Phase 12 or later.
