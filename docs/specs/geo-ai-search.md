# GEO: AI search visibility

Spec for the `geo` module (Roadmap Phase 10). It shows which searches an AI
assistant ran for a prompt, which pages it read, which it cited, and what the
cited pages share. You save the assistant's own data by hand, `geo` turns it
into a compact report, and the `ai-search-audit` skill turns the report into
actions.

Phase 1 reads ChatGPT data that you saved yourself. API adapters (OpenAI web
search, Gemini grounding) come later, on the same capture format.

## Goals

- Turn a saved ChatGPT conversation (Response JSON or HAR) into structured
  captures: prompt, fan-out queries, retrieved pages, cited pages.
- Fetch every page once, store its features, and compare cited pages with pages
  the assistant read and dropped.
- Report where a brand stands for a prompt set and which third-party pages
  mention its competitors but not the brand.
- Check whether AI crawlers may read a site and how much of its text needs
  JavaScript.

Out of scope for Phase 1: driving chatgpt.com, any paid API, search volume,
an LLM call inside the crawler.

## Commands and output

```
lookacrawler geo analyze <file...> --config <brand.json> [--format md|json] [--limit N] [--max-age DAYS] [--detail] [--no-fetch]
lookacrawler geo bots <url|domain> [--js]
```

MCP: one tool, `geo`, input
`{ action: "analyze" | "bots", files?, config?, target?, format?, limit?, maxAge?, detail?, js? }`.
`files` and `config` are paths: the model passes a path and never reads a payload.

`analyze --format md` (the default) prints the Markdown report as plain text,
on stdout and as the MCP tool's text: inside JSON, every newline and quote gets
escaped, which costs tokens and reads worse. Everything else prints one
envelope (exit code 1 when `ok` is false):

```jsonc
{ "ok": true, "data": { ... }, "skipped": [], "persistent": true }   // analyze --format json
{ "ok": true, "origin": "...", "bots": [ ... ] }     // bots
{ "ok": false, "status": "unknown_shape", "file": "...", "seenKeys": ["..."] }
{ "ok": false, "status": "error", "reason": "..." }
```

`analyze` keeps going when one file fails: the report covers the good files,
and `skipped` (a "Skipped files" section in Markdown) lists each failed file
with its status. With no files, `analyze` reports from the captures already
stored for the brand and market.

## Inputs

**Brand config.** A JSON file you keep outside this repository. The repo ships
`examples/geo/acme.json` with a fictional brand.

```jsonc
{
  "brand": { "name": "Acme", "domains": ["acme.example"], "aliases": ["Acme Co"] },
  "competitors": [{ "name": "Rival", "domains": ["rival.example"], "aliases": [] }],
  "market": "en-GB",
  "prompts": ["best project tool for small agencies"]
}
```

`prompts` is optional. When present, the report shows which listed prompts have
no capture yet. `market` labels captures; the tool never mixes markets in one
report.

**ChatGPT Response JSON.** The body of the request that loads a conversation,
copied from the DevTools Network tab (filter by the id after `/c/` in the
conversation URL, reload, open the response).

**HAR.** DevTools "Save all as HAR" after opening one or more conversations.
One HAR can carry many conversations.

**Captures JSON.** Our own format: an array of captures, or
`{ "captures": [...] }`, with `id`, `capturedAt`, `prompt` and optional
`model`, `answer`, `queries`, `retrieved`, `cited` (sources as `{url, title?,
snippet?}`). Tests and hand-written captures use it, and so can other tools
that emit it. `fixtures/geo/captures.json` is an example.

Public reports name the payload keys `search_model_queries` (reportedly renamed
`search_queries` in August 2026), `search_result_groups` and the answer's
content references. We have not seen a real payload yet. Task 7 captures one,
and the adapter is written against it.

## Capture format

```ts
interface Capture {
  id: string;                  // sha256(conversation id + assistant message id)
  engine: "chatgpt";           // later: "openai-api" | "gemini-api"
  model: string | null;        // model slug when the payload carries one
  source: "conversation-json" | "har" | "captures-json";
  capturedAt: string;          // ISO; payload create_time, else file mtime
  market: string;              // from the brand config
  prompt: string;              // the user message
  answer: string;              // assistant text; stored locally, printed only with --detail
  queries: string[] | null;    // fan-out queries; null when the payload has no such field
  retrieved: Source[] | null;  // results the assistant saw; null = field absent, [] = searched, none returned
  cited: Source[];             // sources the answer references
}

interface Source {
  url: string;                 // normalized: no fragment, no utm_* parameters
  domain: string;
  title: string | null;
  snippet: string | null;
}
```

A conversation with several assistant turns that searched yields one capture
per turn. Re-ingesting the same file adds nothing (the id deduplicates).

The store keys captures by brand (the config's first domain) and id, so two
brands can track the same conversation. Page rows (`geo_page`: URL, fetch time,
status, features, pruned text up to 200k characters, heading or list item
texts, outbound link hosts) belong to no brand: mentions of the brand and
competitors are counted at report time, so editing the competitor list needs no
refetch.

## Pipeline

1. **Ingest.** The adapter turns each file into captures and `geo/store.ts`
   saves them.
2. **Collect URLs.** Cited and retrieved URLs from every stored capture for
   the brand and market, the brand's own pages included. The brand homepage is
   not fetched for features: `geo bots` covers it.
3. **Fetch and extract.** For each URL without features newer than
   `--max-age` (default 7 days): fetch the raw HTML with `fetchDocument` (fast
   mode, egress guard, robots.txt for the `lookacrawler` token, per-domain rate
   limit), compute features, store them, drop the HTML. Concurrency is 4.
   A redirect to another origin restarts the fetch under that origin's
   robots.txt. Lasting failures (robots, not HTML, a 4xx other than 429) wait
   for `--max-age` like pages do; transient ones (timeouts, 429, 5xx, anti-bot)
   retry on the next run. `--no-fetch` skips this step and the crawler access
   check, and reports from stored features only.
4. **Report.** `geo/report.ts` reads the store and prints the report.

Features come from raw HTML because pruning removes `<script>` (JSON-LD) and the
Markdown cache stores pruned output. `geo` keeps its own feature store and does
not read features from the Markdown cache.

## Page features

| Field | How |
|---|---|
| `status` | `ok`, HTTP code, `robots`, `blocked`, `error` |
| `title`, `h1` | first `<title>`, first `<h1>` |
| `metaDescriptionLength` | characters |
| `words` | main text after pruning |
| `h2`, `h3`, `lists`, `orderedListItems`, `tables` | counts |
| `schemaTypes` | every JSON-LD `@type`, deduplicated |
| `faq` | `FAQPage` schema present |
| `published`, `modified` | JSON-LD dates, else `article:*_time` meta, else first `<time datetime>` |
| `author` | JSON-LD author or `meta[name=author]` present |
| `format` | rule-based label, below |
| `mentions` | per brand and competitor: count in main text, links to its domains, 1-based position in the page's list items or H2/H3 (null when not a list) |

`format`, first rule that matches wins:

1. `forum`: domain on a short list (reddit.com, quora.com, *.stackexchange.com) or `DiscussionForumPosting` schema.
2. `video`: youtube.com, vimeo.com, or a `VideoObject` as the main entity.
3. `comparison`: title or H1 contains `vs`, `versus`, `alternatives`, `alternativas`, `comparison` or `comparativo`.
4. `listicle`: title contains a number, `best`, `top` or `melhores`, and the page has 3 or more H2/H3 or an ordered list with 3 or more items.
5. `review`: `Review` or `AggregateRating` schema, or `review`, `avaliação` or `análise` in the title.
6. `product`: `Product` schema with `offers`.
7. `guide`: 800 words or more and 3 or more H2.
8. `other`.

Brand matching is case-insensitive and whole-word on the name and aliases.

## AI crawler access (`geo bots`)

For a domain, `geo bots` reports:

- robots.txt verdict for the site root and the given path, per agent token, through `parseRobots(txt, agent)`;
- whether `/llms.txt` exists;
- with `--js`: words from fast mode against words from deep mode for the given URL. Deep mode starts Playwright, so `--js` is opt-in.

A robots.txt that cannot be fetched (429, 5xx, timeout) disallows every agent,
as RFC 9309 says; a 4xx other than 429, or an HTML body, means no rules.

Agent tokens live in `geo/bots-data.ts` with vendor, role and source. Read on
2026-12-21:

| Token | Vendor | Role | Source |
|---|---|---|---|
| `OAI-SearchBot` | OpenAI | search: sites that block it do not appear in ChatGPT search answers | [OpenAI bots](https://platform.openai.com/docs/bots) |
| `ChatGPT-User` | OpenAI | fetches pages on a user's request | same |
| `GPTBot` | OpenAI | training | same |
| `Claude-SearchBot` | Anthropic | search | [Anthropic crawler help](https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler) |
| `Claude-User` | Anthropic | fetches pages on a user's request | same |
| `ClaudeBot` | Anthropic | training | same |
| `PerplexityBot` | Perplexity | search; Perplexity says it does not train on this crawl | [Perplexity bots](https://docs.perplexity.ai/guides/bots) |
| `Perplexity-User` | Perplexity | fetches pages on a user's request | same |
| `Google-Extended` | Google | control token for Google's generative AI use; no HTTP user agent of its own | [Google common crawlers](https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers) |
| `Applebot` | Apple | search (Spotlight, Siri, Safari) | [About Applebot](https://support.apple.com/en-us/119829) |
| `Applebot-Extended` | Apple | training control | same |

The report groups verdicts by role. A site that blocks training agents and
allows search agents can still be cited. Meta's crawler page returned HTTP 400
and Bing's was not read, so neither is in the list yet.

## Report

Markdown by default. JSON (`--format json`) carries the same tables, minified.
Each table shows `--limit` rows (default 15). URLs print as `domain/path`,
truncated to 80 characters. Answer text prints only with `--detail`.

1. **Scope.** Brand, market, captures, distinct prompts, captures per prompt, date range.
2. **Brand status.** Per prompt: brand cited, brand named in the answer, brand pages retrieved.
3. **Fan-out queries.** Query, the prompts it came from, how often it ran.
4. **Domains.** Retrieved count, cited count, cited share, mentions brand, mentions a competitor.
5. **Cited against dropped.** Median words, share per format, share with a table, share with FAQ schema, median age in days, share mentioning a competitor. Below 10 pages in either group the table lists the pages and states that no pattern can be read from so few.
6. **Placement targets.** Third-party pages, cited or retrieved, that mention at least one competitor and not the brand. Ranked by times cited, then competitors mentioned.
7. **Not fetched.** Count per status.
8. **Crawler access** for the brand domain, grouped by role.

Linking each fan-out query to the pages it returned needs the payload to tie
results to queries. Task 7 shows whether it does. Until then the report links
pages to prompts only.

## Errors

- A file with no recognizable conversation: `unknown_shape`, with the file name and up to 50 keys seen. Other files continue.
- An invalid brand config: `error` with the validation message. Nothing runs. Configs above 1 MB, and anything that is not a regular file (a directory, `/dev/zero`), are refused before reading; capture files likewise, under `LOOKACRAWLER_GEO_MAX_HAR_MB`.
- A robots.txt that cannot be fetched blocks its pages for that run only (`robots_unreachable`, retried next run); a robots.txt that disallows the page is kept like a page, until `--max-age`.
- No database on disk (it did not open, or `LOOKACRAWLER_DB_PATH` is `:memory:`): the run reports from memory and says so (`persistent: false`, and a line at the end of the Markdown).
- A page that fails: stored with its status, counted under "Not fetched". `geo` never loops on retries; the fetch layer's own retry applies.
- A HAR above `LOOKACRAWLER_GEO_MAX_HAR_MB` (default 200) without the Rust library: `error` that names the limit and the build command.

## Privacy and security

- A HAR holds session cookies and `Authorization` headers. The HAR adapter reads only `response.content.text` of entries whose URL matches the conversation endpoint, decodes base64 bodies, and never reads, stores or prints request headers or cookies. The docs tell you to delete the HAR after ingest. `.gitignore` gets `*.har`.
- Captures can carry personal data from your ChatGPT account (memory, name). They stay in the local SQLite store (`LOOKACRAWLER_DB_PATH`, `geo_*` tables, untouched by cache pruning). Reports print prompts, and answers only with `--detail`.
- Page fetches go through `validateTargetUrl` and the egress guard, like every other command.
- `geo` is the first MCP tool that reads local files by path. Over stdio that adds nothing: the caller already runs on the machine. Over SSE a remote client names the paths, so `config` and `files` must resolve (symlinks followed) under `LOOKACRAWLER_GEO_DIR`. A capture file outside it is listed in `skipped` and the others still run; a config outside it, or no `LOOKACRAWLER_GEO_DIR` at all, refuses the run.
- Committed fixtures are synthetic. A real payload never enters the repository.

## Rust

Rust runs as an accelerator inside the existing `rust-extractor` crate, through
`rust-extractor-bridge.ts`. CI, the Dockerfile and the release binaries do not
build the crate today, so each piece keeps a TypeScript fallback.

- **Page features** (`features.rs`): one `dom_query` parse reads JSON-LD and meta first, then prunes and counts. FFI symbol `extract_features_ffi(html, url) -> json` (mentions are counted later, from the stored text). Fallback: `geo/features.ts` on `parseLightDocument` (exported from `extractor.ts` for this).
- **HAR filter** (`har.rs`): streams `log.entries`, keeps matching response bodies, and drops headers while parsing. Fallback: parse the whole file under the size cap.

A parity test runs both paths on every fixture and compares the JSON. It skips,
with a printed reason, when the library is absent. Speed and memory claims wait
for the Task 10 benchmark.

Decision for the maintainer: keep the crate optional (recommended; zero change to CI and
releases) or make it a required build for `geo` (needs CI and release-pipeline
changes, removes the fallbacks).

## Testing

- Fixtures in `fixtures/geo/`: `captures.json` (hand-written captures), `pages/*.html` (listicle, comparison, FAQ guide, product, review, JS-only shell; forum and video come from the URL), `robots/*.txt`, `golden/*.md`. Task 8 adds `conversation-min.json` (keys from the real payload, invented values), `conversation-unknown.json` and `capture-min.har` (fake cookies and auth header, to prove they are dropped).
- Unit tests per module in `geo/*.test.ts`.
- Report tests compare output against golden files built from hand-written captures.
- Network steps (page fetch, robots.txt, llms.txt, fast and deep extraction) are injected, so unit tests run offline. CLI and MCP tests spawn the real entry points with `--no-fetch` and the in-memory database, and never inherit `LOOKACRAWLER_ALLOW_LOCAL`.
- Regenerate golden files with `GEO_UPDATE_GOLDEN=1 bun test geo/report.test.ts`, then read the diff.
- The real payload stays on your machine and feeds only the local benchmark and the end-to-end run.

## Implementation plan

Tasks run in this order. Only task 8 needs the real payload; tasks 1 to 6 run on
hand-written captures.

1. **Capture format and config.** `geo/capture.ts` (types, zod schema for the config), `examples/geo/acme.json`, `*.har` in `.gitignore`. Verify: `bun test geo/capture.test.ts`.
2. **Store.** `geo/store.ts`: `geo_capture` and `geo_page` tables, upsert by id, query by brand and market. Verify: tests on an in-memory database.
3. **Crawler access.** `geo/bots-data.ts`, `geo/bots.ts`, reusing `parseRobots`. Verify: tests on `fixtures/geo/robots/`; `--js` covered by a unit test with injected extractors (a spawned Playwright run is too slow for the suite).
4. **Page features (TypeScript).** Export `parseLightDocument`; write `geo/features.ts`. Verify: one test per format rule and per mention case on `fixtures/geo/pages/`.
5. **Report.** `geo/report.ts`, Markdown and JSON. Verify: golden-file tests, including the below-10-pages case.
6. **CLI and MCP.** `geo` in `cli.ts`, one `geo` tool in `index.ts`. Verify: spawned CLI test, MCP tool test in the style of the existing ones.
7. **Real payload.** You save one Response JSON and one HAR from a ChatGPT conversation that searched the web and keep them outside the repo. We record its key layout, check whether ChatGPT's data export (Settings, Data controls) carries the same search fields, and write `fixtures/geo/conversation-min.json` with that layout and invented values. Verify: the fixture parses with the same keys as the real file.
8. **Adapters.** `geo/ingest-chatgpt.ts` (walks the JSON for the known keys, returns `unknown_shape` with the keys seen) and `geo/ingest-har.ts`. Verify: fixture tests, a test that proves cookies and headers never reach the store, and a local run on the real files.
9. **Rust accelerators.** `features.rs`, `har.rs`, FFI symbols, bridge functions. Verify: `bun run build:rust`, parity tests pass locally.
10. **Benchmark.** Time and peak memory for TypeScript against Rust on the real HAR and on 50 fetched pages. Results go in the PR description.
11. **Skill.** `skills/ai-search-audit/SKILL.md`, written fresh: run `geo analyze`, read the report, write a ranked action list (pages to get listed on, queries that need a page, what those pages should contain). README section for `geo`. Verify: run the skill end to end on the example config with fixture captures.
12. **First real run.** Brand configs for LookADev and PetFoodFix (pt-BR and en-GB) live outside this repo. Five prompts per market, captured twice. Success means the report names the fan-out queries, the cited domains and the placement targets for each market, with no unknown_shape errors.

Before the PR: full `bun test` passes and the cross-model review runs on the diff.

## Open questions

- Required or optional Rust crate (see Rust).
- Whether the payload ties results to fan-out queries (Task 7).
- Whether ChatGPT's data export carries search metadata. If it does, one export replaces many manual saves (Task 7).
- Building the crate in CI so parity tests run there. This changes CI config and needs your approval.
