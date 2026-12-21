# LookaCrawler - Project Development Roadmap

This document outlines the planned development phases, current progress, and implementation milestones for LookaCrawler.

---

## Roadmap Overview

```
Phase 1: Setup & Protocol Core [COMPLETED]
   │
   ├── Phase 2: Fast Fetch & DOM Pruning [COMPLETED]
   │
   ├── Phase 3: Playwright Deep Engine & Network Blocking [COMPLETED]
   │
   ├── Phase 4: Readability & Markdown Pipeline [COMPLETED]
   │
   ├── Phase 5: Caching & Memory Layer [COMPLETED]
   │
   ├── Phase 6: Benchmarks & E2E Validation [COMPLETED]
   │
   ├── Phase 7: Resilience, Proxying & Challenge Detection [COMPLETED]
   │
    ├── Phase 8: Structured JSON Schema & Batch Extraction [COMPLETED]
    │
    ├── Phase 9: CLI Interface & Docker Packaging [COMPLETED]
    │
    ├── Phase 10: AI search visibility, GEO/AEO [IN PROGRESS]
    │
    └── Phase 11: Technical and on-page SEO audit [COMPLETED]
```

---

## Phase Breakdown

### Phase 1: Setup & Core Infrastructure (Status: COMPLETED)
- [x] Initialize Bun project environment and dependencies (`@modelcontextprotocol/sdk`, `cheerio`, `@mozilla/readability`, `jsdom`, `turndown`, `playwright`, `zod`).
- [x] Configure TypeScript (`tsconfig.json`).
- [x] Implement initial MCP Server file (`index.ts`) establishing standard stdio transport.
- [x] Declare `extract_web_content` tool definition and schema validation.

---

### Phase 2: Fast Scraping Engine & DOM Pruning (Status: COMPLETED)
- [x] Implement `fetchHtml(url)` using native HTTP `fetch()`.
- [x] Handle HTTP status codes, timeouts, and error handling.
- [x] Implement DOM pruning (remove `script`, `style`, `svg`, `iframe`, `noscript`, `nav`, `footer`, `form`).
- [x] Implement `css_selector` DOM targeting logic.

---

### Phase 3: Playwright Deep Engine & Network Interception (Status: COMPLETED)
- [x] Implement lightweight Playwright Chromium engine manager (`extractDeep`).
- [x] Configure request interception to abort `image`, `stylesheet`, `font`, `media`, and `other` requests.
- [x] Wait for DOM content loaded state and SPA hydration.
- [x] Extract JS-rendered HTML DOM safely with browser lifecycle teardown in `finally`.

---

### Phase 4: Readability & Markdown Pipeline (Status: COMPLETED)
- [x] Pass pruned HTML string into JSDOM + `@mozilla/readability`.
- [x] Pass Readability content into Turndown Markdown converter.
- [x] Apply whitespace collapsing regex (`\n{3,}` -> `\n\n`) for maximum token compression.
- [x] Refactor pipeline into shared `processHtmlToMarkdown` helper function.

---

### Phase 5: Caching & Memory Layer (Status: COMPLETED)
- [x] Implement local SQLite database caching (`cache.ts` / `crawler_cache.sqlite`) to avoid re-crawling identical URLs within TTL (24h).
- [x] Integrate cache lookup and automatic persistence in `extract_web_content` MCP tool.

---

### Phase 6: Benchmarks & E2E Validation (Status: COMPLETED)
- [x] Create comprehensive automated unit and integration test suite (`cache.test.ts`, `extractor.test.ts`).
- [x] Implement benchmark utility script (`benchmark.ts`) to measure token/byte reduction percentage (Achieved: 73.24% token savings, exceeding >70% target).
- [x] Verify MCP Server stdio transport execution and build outputs (`bun run build`).

---

### Phase 7: Resilience, Proxying & Challenge Detection (Status: COMPLETED)
- [x] Custom HTTP headers and cookies support in `extract_web_content` MCP options (`headers`, `cookies`).
- [x] Proxy support (HTTP/SOCKS5 proxies) for both `fast` native fetch and `deep` browser crawls (`proxy`).
- [x] Cloudflare / CAPTCHA challenge signature detection (`detectAntiBot`).
- [x] Per-domain rate limiting (`RateLimiter`) and exponential backoff retries (`retryWithBackoff`).
- [x] MIT Open Source License (`LICENSE`) added for open-source ecosystem distribution.

---

### Phase 8: Structured JSON Schema & Batch Extraction (Status: COMPLETED)
- [x] Implement `batch_extract_web_content` MCP tool for concurrent multi-URL scraping with aggregate token reporting.
- [x] Implement structured JSON extraction mode (`extract_structured_data` & `extractStructured`) using custom CSS selector schemas.
- [x] Support metadata extraction (`extractMetadata`: Open Graph tags, canonical URLs, publication date, author, description, keywords).

---

### Phase 9: CLI Interface & Docker Packaging (Status: COMPLETED)
- [x] Create zero-dependency CLI interface (`cli.ts` / `lookacrawler` bin command).
- [x] Create Dockerfile with pre-baked Playwright Chromium dependencies for isolated container execution.
- [x] Support HTTP/SSE transport mode (`--transport sse --port 3000`) alongside `stdio` transport for remote server deployments.
- [x] Add CLI test suite (`cli.test.ts`) and npm CLI scripts.

---

## Organic Growth Suite (Planned)

LookaCrawler grows from page extraction into a toolkit for organic distribution: AI answers (GEO/AEO), Google search (SEO) and the skills an agent needs to act on both. Each phase below is its own sub-project with its own spec, tests and PR.

Design rules for every phase:

- Lightweight: no new runtime dependency when a few lines do the job, bounded concurrency, and pages processed one at a time without holding raw HTML after its features are stored.
- Rust where it pays: hot paths (HTML parsing, large-file parsing) go into the existing `rust-extractor` crate as accelerators. A TypeScript path stays as the fallback, because CI, the Dockerfile and the release binaries do not build the crate today. Each Rust piece ships with a parity test against its fallback and a local benchmark before anyone claims a speedup.
- Token economy at the MCP surface: one tool per module, selected by an `action` parameter, compact output by default and full detail only on request. Inputs pass as file paths, so the model never reads raw payloads.
- Deterministic core: commands return counts and tables. The calling model writes advice, through the module's skill.
- Brand data stays out of this repository: prompts, competitors and captures live in the operator's own config. The repo ships synthetic examples only.

Data sources carry a label: **free**, **own key** (the operator's credentials, no charge or a free quota) or **paid** (optional adapter, never required). "Checked" means we read the vendor's own page on the date given; "unverified" means only secondary sources so far.

### Phase 10: AI search visibility, GEO/AEO (Status: IN PROGRESS)
Spec: [`docs/specs/geo-ai-search.md`](docs/specs/geo-ai-search.md).
- [x] Capture format, brand config and local store; `geo analyze` on hand-written captures (`captures-json`).
- [ ] Ingest saved ChatGPT conversation JSON and HAR files into that format (free; waits for one real payload).
- [x] Fetch every retrieved and cited page, extract page features, compare cited against dropped pages.
- [x] AI crawler access check (`geo bots`): robots.txt rules per AI user agent, `llms.txt`, text that only renders with JavaScript (free; agent tokens checked 2026-12-21).
- [x] Compact report (Markdown or JSON), CLI command and one `geo` MCP tool.
- [ ] Rust accelerators with parity tests and a benchmark; the `ai-search-audit` skill.
- [ ] Later: API adapters for repeated runs (OpenAI web search, Gemini grounding; own key, docs not yet re-read) and an import of Bing Webmaster Tools AI Performance exports (free; no API reported as of early 2026, unverified).

### Phase 11: Technical and on-page SEO audit (Status: COMPLETED 2026-12-21)
Spec: [`docs/specs/seo-audit.md`](docs/specs/seo-audit.md).
- [x] `seo audit <url>`: a site crawl on the shared `crawlPages` engine (the one `crawlWebsite` now wraps) checks titles, meta descriptions, H1, canonicals, noindex and Googlebot blocks, hreflang pairs, status codes, redirect chains, internal links and orphan pages, sitemap coverage and schema.org types (free). `audit <url>` keeps its one-page JSON for `intel` and `growth-planner`.
- [x] `competitor-intelligence.ts` parses with linkedom and reads the head through `seo/page.ts`; golden files pinned the output before the move. `crawler.ts` and `contacts.ts` still use JSDOM.
- [x] `seo vitals <url>`: Core Web Vitals through the PageSpeed Insights API, field and lab data apart (own key in `LOOKACRAWLER_PAGESPEED_KEY`; checked 2026-12-21). A keyless call answered HTTP 429 with a daily quota of 0 that day, so in practice the key is required. Google says it will stop returning Chrome UX Report field data in PSI, with no date; the CrUX API is the replacement.
- [ ] Later: the CrUX API adapter when PSI drops field data, and a store for run-over-run diffs (new 404s, lost pages).

### Phase 12: Keyword and demand research (Status: PLANNED)
- [ ] Google Search Console API for the operator's own sites: queries, impressions, clicks, average position (own key; not re-checked).
- [ ] Query expansion from Google autocomplete suggestions (free; unofficial endpoint, rate limits apply).
- [ ] Google Trends: CSV import from trends.google.com first (free); an adapter for the official Trends API once the operator has access, since Google still limits it to approved alpha testers (unverified for late 2026).
- [ ] Search volume: no free source exists. Optional paid provider adapter only.
- [ ] Feed GEO fan-out queries and TikTok Creative Center trends (`tiktok.ts`) into the same keyword list.

### Phase 13: Skills and agent distribution (Status: PLANNED)
- [ ] Each module ships a `skills/<name>/SKILL.md` in the Agent Skills format, written fresh for this public repo. Portability across Claude Code, Codex, Gemini CLI and others rests on secondary sources so far (unverified).
- [ ] `lookacrawler skills install --target <agent>` links the skills into the agent's skill folder.
- [ ] A combined `organic-plan` skill that reads the GEO, SEO and keyword outputs and writes one prioritized plan.

