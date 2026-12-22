<div align="center">

# LookaCrawler

**Open-source web crawler, AI search (GEO/AEO) checker and SEO auditor for organic growth. It runs on your machine and plugs into any LLM through MCP.**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Bun](https://img.shields.io/badge/Bun-1.1%2B-black.svg?logo=bun)](https://bun.sh)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-blue.svg?logo=typescript)](https://www.typescriptlang.org)
[![MCP Ready](https://img.shields.io/badge/MCP-JSON--RPC%202.0-8A2BE2.svg)](https://modelcontextprotocol.io)
[![GitHub Stars](https://img.shields.io/github/stars/lucasmartins-ai/lookacrawler?style=social)](https://github.com/lucasmartins-ai/lookacrawler)
[![Local-First](https://img.shields.io/badge/Privacy-Local--first-success.svg)](SECURITY.md)

</div>

LookaCrawler gives your model three jobs it can run from one install:

- **Read the web.** Clean Markdown from any page, with a median of 90% fewer tokens than the raw HTML (23–98% across 8 public pages, `benchmark-live.ts`, run 2026-12-21).
- **Check AI search (GEO/AEO).** See which pages ChatGPT cited or dropped for your prompts, and which AI crawlers your `robots.txt` lets in.
- **Audit SEO.** Crawl your site for broken links, redirect chains, duplicate titles, canonical and hreflang mistakes, orphan pages and sitemap gaps, and read Core Web Vitals from PageSpeed Insights.

Every command is also an MCP tool, so Claude, Cursor, Codex or any MCP client can call it. No paid API, no telemetry. Results come back as compact Markdown or JSON.

## Install

You need [Bun](https://bun.sh) 1.1 or newer.

```bash
git clone https://github.com/lucasmartins-ai/lookacrawler.git
cd lookacrawler
bun install
```

Tagged releases also ship single binaries (`lookacrawler-darwin-arm64`, `lookacrawler-linux-x64`, with `SHA256SUMS`). See [Single binary](#single-binary).

## Try it

```bash
bun run cli.ts extract https://bun.sh/docs/test/writing
bun run cli.ts seo audit https://example.com --max-pages 50
bun run cli.ts geo bots https://example.com
bun run cli.ts geo analyze fixtures/geo/captures.json --config examples/geo/acme.json --no-fetch
```

The last line runs the GEO report on the synthetic captures shipped in the repo, with no network calls.

## Use it from your LLM (MCP)

`lookacrawler init` adds the MCP server to Claude Code (`~/.claude.json`), Cursor (`~/.cursor/mcp.json`) and Codex (`~/.codex/config.toml`) when those files exist. It backs each file up first (`<file>.lookacrawler-backup-<time>`), leaves alone any file it cannot parse or that already has a `lookacrawler` entry, and `--dry-run` prints what it would add without writing anything.

```bash
bun run cli.ts init --dry-run
bun run cli.ts init
```

For Claude Desktop or any other client, add it by hand:

```json
{
  "mcpServers": {
    "lookacrawler": {
      "command": "bun",
      "args": ["run", "/absolute/path/to/lookacrawler/index.ts"]
    }
  }
}
```

Then ask your model, for example:

> *"Use lookacrawler to audit the SEO of https://example.com and list the five fixes that matter most."*

The server registers 22 tools. The ones this README covers:

| Tool | What it does |
| --- | --- |
| `extract_web_content`, `batch_extract_web_content` | Page to Markdown, one URL or many |
| `map_website`, `crawl_website` | URL discovery and recursive crawl of one domain |
| `extract_structured_data` | Metadata and CSS-selector fields as JSON |
| `geo` | `action: "analyze"` (AI search report) or `"bots"` (AI crawler access) |
| `seo` | `action: "audit"` (site crawl) or `"vitals"` (Core Web Vitals) |
| `audit_company_website` | One-page SEO and conversion checklist |

It also exposes resources (`crawler://metrics`, `crawler://cache/stats`) and two prompts (`crawl-and-summarize`, `compare-pages`). The lead-generation and social tools are listed under [More commands](#more-commands).

For a remote client, run the server over SSE (`bun run cli.ts serve --transport sse --port 3000`) and read [SSE server security](#sse-server-security) first.

## Extract

```bash
bun run cli.ts extract https://example.com --link-format references --output page.md
bun run cli.ts extract https://example.com --mode deep --selector "main" --json
bun run cli.ts map https://example.com --max-urls 500
bun run cli.ts crawl https://example.com/docs --max-depth 2 --max-pages 15 --include /docs/
bun run cli.ts batch https://site1.com https://site2.com --concurrency 4
bun run cli.ts structured https://example.com --schema '{"title":"h1","links":"a"}'
```

- **Token pruning.** Extraction drops scripts, styles, inline SVGs, tracking tags, navigation, footers, stray forms and link-heavy boilerplate (over 80% link text), then runs Readability and Turndown.
- **Links and images.** `--link-format inline|references|strip` (references turn repeated URLs into footnotes) and `--image-mode markdown|alt_only|ignore`.
- **Two engines.** `fast` is a plain HTTP GET with backoff. `deep` renders the page in headless Chrome through Playwright and can click, scroll, type and wait before it reads the page. When a bot wall blocks `fast`, the CLI retries in the browser; `--no-escalate` turns that off. The library and MCP server escalate only with `LOOKACRAWLER_AUTO_STEALTH=1`, and otherwise return an `anti_bot` failure. Challenge pages (CAPTCHA, bot checks) come back as reported failures; nothing solves them.
- **Map and crawl.** `map` reads `robots.txt`, sitemaps and home-page links. `crawl` walks one domain breadth-first with depth, page and URL-pattern limits (substrings, `*` as the only wildcard) and counts tokens as it goes.
- **robots.txt.** `map`, `crawl` and `seo audit` obey `Disallow`/`Allow` for `User-agent: *` or `User-agent: lookacrawler` (a `lookacrawler` group replaces `*`). Skipped URLs come back in `skippedByRobots`, and `robots` reports `applied`, `none`, `unreachable` (5xx or timeout: nothing is fetched, per RFC 9309) or `ignored`. Fast mode also refuses a redirect into a disallowed path. Opt out with `--ignore-robots` on a site you own; in `seo audit` it covers only the start host and its www twin. A single-URL `extract` is your own request and does not read `robots.txt`.
- **Cache.** Extracted Markdown lands in a local SQLite file (`crawler_cache.sqlite`, 24 h TTL); `--no-cache` skips it.

## GEO: visibility in AI search

```bash
bun run cli.ts geo analyze captures.json --config brand.json
bun run cli.ts geo bots https://example.com --js
```

`geo analyze` reads ChatGPT answers you captured yourself, in lookacrawler's capture format, and a brand config (your brand, competitors, prompts). It fetches every page the answers retrieved or cited and reports:

- the fan-out queries behind each prompt, and whether your brand appeared;
- the domains cited, and how cited pages differ from the ones retrieved and dropped;
- placement targets: third-party pages that name a competitor and not you;
- AI crawler access for the domains involved.

The format and the brand config are specified in [`docs/specs/geo-ai-search.md`](docs/specs/geo-ai-search.md); [`examples/geo/acme.json`](examples/geo/acme.json) and [`fixtures/geo/captures.json`](fixtures/geo/captures.json) are synthetic examples. Importing a raw ChatGPT conversation export or HAR file is still on the [roadmap](ROADMAP.md).

`geo bots` checks your `robots.txt` against 11 AI user agents from OpenAI, Anthropic, Perplexity, Google and Apple, split into search, user and training roles. It also looks for `llms.txt`, and with `--js` it opens a browser to measure how much of the page text needs JavaScript.

Both print Markdown by default; `--format json` returns `{ ok: true, data, ... }`.

## SEO audit

```bash
bun run cli.ts seo audit https://example.com
bun run cli.ts seo audit https://example.com --max-pages 300 --exclude /tag/ --format json
bun run cli.ts seo vitals https://example.com --strategy mobile
```

`seo audit` follows the start URL through its redirects (apex to www, http to https) under each origin's `robots.txt`, reads the sitemaps listed there (or `/sitemap.xml`), crawls the final host by links, then fetches the sitemap URLs the links missed and the canonical and hreflang targets the site names. A redirect that leaves the host is listed and not followed. It stores nothing. The report covers:

| Check | What it flags |
| --- | --- |
| Status codes | Pages that did not answer 200, and where they are linked from |
| Redirects | Chains of two or more hops, redirect limits, internal links that point at a redirect |
| Titles, meta descriptions | Missing, outside 20–65 / 70–165 characters, duplicated across indexable pages |
| H1 | Indexable pages with no H1 or more than one |
| Canonicals | Missing, conflicting, pointing elsewhere, pointing at a broken page or another host |
| Indexability | `noindex` pages (meta tag or `X-Robots-Tag`), those listed in a sitemap, URLs Googlebot may not fetch |
| hreflang | Invalid codes (`en-UK`), missing self-reference, missing return links, broken targets, x-default coverage |
| Internal links | Broken targets, links to host variants, indexable pages with one inbound link or none |
| Orphan pages | Sitemap URLs that no crawled page links to |
| Sitemap coverage | Indexable pages missing from every sitemap, listed URLs that redirect, fail, are `noindex` or name another canonical |
| Structured data | schema.org types found, pages without JSON-LD, JSON-LD that does not parse |

Defaults: 100 pages (up to 1,000 with `--max-pages`), depth 5, 15 rows per table (`--limit`). The scope line says how many pages came from links and how many from sitemaps, and whether the budget ran out; when it did, an orphan reads "no link found from the N crawled pages". A start URL that `robots.txt` disallows returns `{ ok: false, status: "robots" }` and exit code 1.

`seo vitals` asks the PageSpeed Insights API about one URL and reports field data (Chrome UX Report, 28 days of real visits, for the URL and its origin) apart from lab data (one Lighthouse run). Set `LOOKACRAWLER_PAGESPEED_KEY` to a Google Cloud API key with the PageSpeed Insights API enabled; the key goes out in a header and never appears in output or errors. On 2026-12-21 a call without a key got HTTP 429 with a daily quota of 0, so plan on the key. Google says PSI will stop returning Chrome UX Report data, with no date given; the CrUX API adapter is on the [roadmap](ROADMAP.md).

`audit <url>` (MCP `audit_company_website`) stays a one-page checklist in JSON, with conversion channels and a digital-maturity score; `intel` builds on it.

## More commands

```bash
# Contacts and local businesses
bun run cli.ts contacts https://example.com
bun run cli.ts places "dentists in Bristol" --limit 5 --csv -o places.csv
bun run cli.ts maps "dental clinic" "Bristol" --limit 20        # needs the Maps engine, see below
bun run cli.ts enrich https://example.com --title "Example Ltd" --mode fast
bun run cli.ts enrich-batch leads.json --concurrency 3 -o enriched.json

# Company registers (Companies House UK, Receita Federal BR)
bun run cli.ts leaders "Acme Widgets Ltd" --country UK --site https://acme.example
bun run cli.ts leaders --cnpj 11.222.333/0001-81

# Growth planning and outreach drafts (nothing is sent)
bun run cli.ts intel --site https://example.com --niche "dental clinic" --loc Bristol --limit 3
bun run cli.ts gtm --niche "dental clinic" --loc Bristol --limit 5 --out leads.jsonl

# Copy and intent
bun run cli.ts antislop "No cenário atual, uma solução revolucionária"
bun run cli.ts intent "Procuro um sofá até R$ 2.500"
bun run cli.ts social-lookup https://www.instagram.com/example/
bun run cli.ts intent-search "recommend a dentist Goiania" --subreddit goiania

# Maps scraper as a local service (127.0.0.1:8088); maps, gtm and intel use it when it is up
bun run cli.ts daemon start
bun run cli.ts daemon status
bun run cli.ts daemon stop
```

- `leaders` reads directors and partners from the official register: Companies House (UK, public register pages, one request every 0.6 s) and the Receita Federal partner list (BR, BrasilAPI with MinhaReceita as fallback). It reads the company's site once for the company number, CNPJ or postcode it prints. Each result says how it tied the record to your input (`match`: `registry_number`, `name_and_postcode`, `name_only`, `site_only`) and whether that is strong enough to use (`confirmed`). It never guesses emails.
- `places` writes CSV with formula-injection guards.

`bun run cli.ts --help` lists every command and option.

### TikTok (public data, no login)

```bash
bun run cli.ts tiktok profile @khaby.lame --limit 10
bun run cli.ts tiktok trends --region BR --period 7 --kind hashtag
```

Same as the MCP tools `tiktok_profile` and `tiktok_trends`. Output envelope:
`{ "ok": true, "source": "yt-dlp"|"browser"|"creative-center", "items": [...] }` or
`{ "ok": false, "status": "blocked"|"error", "reason": "..." }` (exit code 1).
`blocked` means TikTok answered 403/429 or a CAPTCHA: final, do not retry.
Profiles need `yt-dlp` with `curl_cffi` on PATH (`LOOKACRAWLER_YTDLP` overrides
the binary). Nothing here logs in, signs requests or solves CAPTCHAs; from a
headless browser TikTok often answers with a CAPTCHA (profiles) or 403 (Creative
Center). Measurements and limits: [docs/specs/tiktok.md](docs/specs/tiktok.md).

### Watch an account (TikTok, Instagram, Threads, Facebook, X)

```bash
bun run cli.ts watch https://x.com/AnthropicAI --limit 5
bun run cli.ts watch @example --platform instagram
```

Same as the MCP tool `watch_social`. One shape for every network:
`{ ok, platform, handle, source, observedAt, profile: {name, bio, followers, following, posts}, posts: [{url, author, text, publishedAt, views, likes, comments, shares}] }`,
or `{ ok: false, status: "invalid_input"|"bridge_offline"|"not_logged_in"|"blocked"|"error", reason }` (exit 1).
Instagram, Threads, Facebook and X are read from the rendered page in the
logged-in Chrome tab of the local bridge (`127.0.0.1:8765`), read-only. TikTok
falls back to that tab when yt-dlp and the headless browser fail. Fields a page
does not show stay `null`. A CAPTCHA is reported as `blocked` and never solved.
Set `BRIDGE_SESSION` to keep a job in its own bridge tabs.

### Google Maps engine (optional)

The `maps` command, `daemon`, `gtm`, `intel` and the `discover_local_leads` MCP
tool drive a Google Maps scraper written in Go. Its source lives in
[`google-maps-scraper/`](google-maps-scraper/) (MIT, originally by
[Georgios Komninos (gosom)](https://github.com/gosom/google-maps-scraper), via
[coelhobugado/google-maps-scraper](https://github.com/coelhobugado/google-maps-scraper),
with local fixes for hangs and leaked browsers).

> **Responsible use.** Google's Maps Platform terms restrict scraping Google Maps
> content. Use this engine for low-volume research you review yourself, respect
> each site's terms, and prefer the official Places API for commercial volume.

Build it once (needs Go 1.26+; `install-browser` also needs Node.js 18+; the Docker image ships it built):

```bash
bun run build:maps
cd google-maps-scraper && ./maps-leads install-browser   # first run only
```

The binary is looked up next to `cli.ts`, in `../google-maps-scraper/`, or at
`$MAPS_LEADS_BIN` (an explicit path that does not exist is an error, not a
fallback). Without it, `maps` fails fast with a clear message; `extract`,
`crawl`, `contacts`, `places` and `enrich` are unaffected. Pass `--email` to let
the scraper extract public emails during discovery.

## Optional AI judgments (Jev)

With a TypeSafe key (`TYPESAFE_API_KEY`, or the macOS Keychain item `typesafe`),
`gtm` drops leads that clearly miss the niche, and `gtm`, `enrich` and
`enrich-batch` pick the decision maker among the names found on a site. For that they send the
niche and location, lead names and categories, person names and short page
excerpts around them to `https://api.typesafe.ai`. Without a key nothing is
sent and the commands keep every lead and name. `LOOKACRAWLER_JEV=off` turns it
off even with a key.

## Proxies and TLS

- **Rotating proxies.** Export `LOOKACRAWLER_PROXIES` with a comma or whitespace separated list of URLs. Every request without an explicit `--proxy` pulls the next entry, so one blocked IP does not stop the run.
- **Local proxy (Tor, mitmproxy, a sidecar).** A `proxy` passed per request must be a public host. List trusted local proxies in `LOOKACRAWLER_ALLOWED_PROXIES` (comma separated, exact URLs); entries in `LOOKACRAWLER_PROXIES` are trusted too.
- **TLS-intercepting proxy.** Export `LOOKACRAWLER_INSECURE_TLS=true` to accept the proxy's forged certificate. It is off by default; keep it off on networks you do not trust.

## SSE server security

| Variable | Effect |
| --- | --- |
| `LOOKACRAWLER_SSE_TOKEN` | Bearer token required on every request. If the server is bound to a non-loopback address (e.g. `--host 0.0.0.0`) and this is unset, a random token is generated and printed at startup. |
| `LOOKACRAWLER_SSE_ALLOWED_ORIGINS` | Comma-separated web origins allowed to call the server from a browser (CORS). Requests with any other `Origin` header are refused. CLI/desktop MCP clients are unaffected. |
| `LOOKACRAWLER_SSE_ALLOW_UNAUTHENTICATED` | `true` disables the token requirement on non-loopback binds. Only for isolated networks. |
| `LOOKACRAWLER_SSE_MAX_SESSIONS` | Maximum concurrent SSE clients (each gets its own MCP session). Default `16`; further connections get `503` until one disconnects. |
| `LOOKACRAWLER_MAX_BROWSERS` | Maximum concurrent Chromium processes (one per distinct proxy). Default `4`; idle ones are closed after `LOOKACRAWLER_BROWSER_IDLE_MS` (default 120000). |
| `LOOKACRAWLER_NO_SANDBOX` | `1` starts Chromium without its sandbox. Only for a container or VM you trust; the Docker image sets it. |

Every outbound connection goes through a built-in loopback egress guard that
resolves each destination once, refuses private, link-local and loopback
addresses, and connects to the exact IP it checked. The guard covers redirects
and the requests a page makes on its own (fetch, XHR, WebSocket) in `deep` mode,
and it blocks DNS rebinding. With a proxy (`--proxy`, `LOOKACRAWLER_PROXIES`)
the guard sits in front of it: it validates the destination, then asks the proxy
to connect to that IP (HTTP `CONNECT`, SOCKS5 with optional user/password, or
SOCKS4). A proxy, trusted local ones included, can never reach an internal host
this way. Side effect: DNS resolves on this machine, not at the proxy, so
geo-DNS and CDN edges follow your location rather than the proxy's, and SOCKS4
cannot reach IPv6-only sites. `LOOKACRAWLER_ALLOW_LOCAL=true` turns all of this
off and talks to the proxy directly (for local development only).

## Firecrawl v2-compatible API

The SSE server also answers `POST /v2/scrape`, `POST /v2/map`, `POST /v2/crawl`
and `GET /v2/crawl/:id` in Firecrawl's v2 shapes, behind the same token and
egress guard. Point a Firecrawl SDK at it:

```js
import { Firecrawl } from "firecrawl";
const app = new Firecrawl({ apiUrl: "http://127.0.0.1:3000", apiKey: process.env.LOOKACRAWLER_SSE_TOKEN });
const doc = await app.scrape("https://example.com", { formats: ["markdown", "links"] });
```

The server accepts only what lookacrawler can honour; anything else gets a `400`
that names the field, never a silent no-op:

- Formats: `markdown` and `links`. No screenshots, HTML, JSON extraction or summaries.
- `proxy`: `basic`/`auto` fetch over HTTP (`auto` escalates to the browser on an
  anti-bot page when `LOOKACRAWLER_AUTO_STEALTH=1`); `stealth`/`enhanced`, `waitFor` and `actions` (`wait`,
  `click`, `scroll`) use the browser.
- Map covers one host (`includeSubdomains: false`), sitemap plus home-page links;
  `search` ranks matching URLs first; `limit` up to 5,000.
- Crawl `limit` up to 100 pages, `maxDiscoveryDepth` up to 5, at most 2 crawls
  running. `includePaths`/`excludePaths` are plain path substrings; regex syntax
  and quantifiers (`*`, `+`, `?`) get a 400. Crawls obey robots.txt unless
  `ignoreRobotsTxt` is `true`. `headers` go only to the start
  origin. Finished jobs live in memory for an hour, within a 200 MB budget.
- `timeout` bounds the whole scrape or map (`408` when it runs out).
  `metadata.statusCode` is always `200`. Fast mode turns an HTTP 4xx/5xx into an
  error; browser mode (`stealth`, `actions`) still returns the rendered error page.
- No `/v2/search`, batch scrape, crawl cancel, `location` or v0/v1 routes.

## Single binary

Tagged releases attach `lookacrawler-darwin-arm64` and `lookacrawler-linux-x64`
(with `SHA256SUMS`). Each one carries the Rust extractor, which is faster than the
TypeScript one; pages it cannot process go to the TypeScript extractor. The two
write the same content with small Markdown differences (`-` or `*` for list items,
the language after a code fence).
Build them yourself with `bun run build:rust`, then `bun run build:darwin-arm64`
or `bun run build:linux-x64` on that same system (output in `dist/`). Fast mode, `map`, `crawl`,
`contacts`, `serve` and `init` work from the binary alone. Playwright is not
bundled: deep mode needs `npm i playwright && npx playwright install chromium`
in a folder you choose, with `LOOKACRAWLER_PLAYWRIGHT_DIR` set to that folder
(or the `node_modules` beside the binary). The binary never loads Playwright
from the working directory, so a project you open cannot plant its own copy.

From source, `bun run build:rust` (needs Rust) is enough: the next run finds the
library. `LOOKACRAWLER_RUST_LIB` points to a library elsewhere, and
`LOOKACRAWLER_DISABLE_RUST=1` goes back to the TypeScript extractor.

## Docker

```bash
docker build -t lookacrawler .
docker run -p 3000:3000 -e LOOKACRAWLER_SSE_TOKEN="$(openssl rand -hex 24)" lookacrawler
```

The container listens on `0.0.0.0`, so a token is always required. Without
`LOOKACRAWLER_SSE_TOKEN` it generates a random one on each start and prints it
in the container logs. It runs as an unprivileged user and includes the Rust
extractor, Chromium and the Maps engine.

## How it compares

| Feature | LookaCrawler | Firecrawl (Cloud) | Jina Reader |
| :--- | :---: | :---: | :---: |
| **Pricing / Cost** | **$0.00 (MIT, self-hosted)** | Free tier of 1,000 credits/month; paid plans from $19/month (Hobby, $16 billed annually) to $749/month (Scale), Enterprise custom | Rate-limited API |
| **Token Reduction** | **Median 90% fewer tokens (real pages) + footnotes** | Standard Markdown | Basic Markdown |
| **Autonomous Crawling** | **Native `map` & `crawl` (BFS + URL patterns)** | Cloud Crawler | Single-page only |
| **Pre-Crawl Actions** | **Native Playwright (click, scroll, fill)** | Paid Addon | None |
| **Link Formatting** | **Inline, References Footnotes, Strip** | Inline only | Inline only |
| **Data Privacy** | **Local-first (Zero Telemetry)** | Cloud Provider | Cloud API |
| **MCP Integration** | **Native Tools + Resources + Prompts** | Official MCP server (`firecrawl-mcp`) and a hosted OAuth connector | None |
| **JS Rendering** | **Real Chrome (Playwright)** | Cloud Proxies | Basic Headers |
| **Local SQLite Cache** | **Built-in (24h TTL cache)** | Redis / Paid Addon | None |

Firecrawl rows checked on 2026-11-21 against the [pricing page](https://www.firecrawl.dev/pricing) (prices "effective September 4, 2026", USD), the [firecrawl-mcp-server README](https://github.com/firecrawl/firecrawl-mcp-server) and the [MCP docs](https://docs.firecrawl.dev/mcp-server). Firecrawl also ships Firecrawl Local and a self-hosted server under AGPL-3.0 ([README](https://github.com/firecrawl/firecrawl)); the column above describes the cloud service.

## Architecture and tests

```text
Incoming URL ──► [Local SQLite Cache Check] ──(Hit)──► Return Cached Markdown
                       │ (Miss)
                       ▼
            [Fast HTTP GET Request] ──(Blocked?)──► [Escalate to Browser Rendering]
                       │                                      │
                       ▼                                      ▼
            [HTML DOM Tree Parser] ◄──────────────────────────┘
                       │
                       ▼
       [Aggressive Token Noise Pruner]
       (Strips SVG, Nav, Ads, Tracking, CSS, JS)
                       │
                       ▼
         [Mozilla Readability Engine]
                       │
                       ▼
         [Turndown Markdown Converter] ──► Return Clean LLM Markdown
```

The GEO and SEO modules (`geo/`, `seo/`) share one page pass on linkedom and the
same fetch path, so the egress guard, per-host rate limit and response cap apply
to them too. Each has a spec in [`docs/specs/`](docs/specs/).

```bash
bun run test
LOOKACRAWLER_DB_PATH=:memory: bun benchmark-live.ts   # the token numbers above
```

What comes next is in [ROADMAP.md](ROADMAP.md): keyword and Search Console data (Phase 12), then agent skills for each module (Phase 13).

## Star and support

If LookaCrawler saves you API fees or tokens, star the repository so other developers find it, and open an issue or PR for rendering fixes and crawler features.

---

## Built by LookADev

[`lookacrawler`](https://github.com/lucasmartins-ai/lookacrawler) is built and maintained by [LookADev](https://lookadev.com), an engineering studio specializing in AI agents, web architecture, and token optimization.

**Start a project → [lookadev.com](https://lookadev.com)** · **Email: [lucas@lookadev.com](mailto:lucas@lookadev.com)**

## License

Open-source software licensed under the [MIT License](LICENSE).
