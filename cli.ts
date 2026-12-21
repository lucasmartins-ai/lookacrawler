#!/usr/bin/env bun
import { formatJinaReader } from "./jina-format.js";

import { readFile, writeFile } from "fs/promises";
import { failureEnvelope } from "./errors.js";
import { EXCEL_PT_BR, toSafeCsv } from "./csv-safe.js";

const VERSION = "1.1.2";

function showHelp() {
  console.log(`
LookaCrawler CLI v${VERSION}
Token-optimized web crawler & LLM extraction tool.

Usage:
  lookacrawler <command> [options]

Commands:
  init [--dry-run]            Add the lookacrawler MCP server to Claude Code, Cursor and Codex.
  extract <url>              Extract token-optimized Markdown from a URL.
  contacts <url>              Extract emails, phones, WhatsApp links and social profiles.
  places <query>              Search local businesses on Google Maps.
  map <url>                   Discover domain URLs via robots.txt, sitemaps, and links.
  crawl <url>                 Recursively crawl pages within domain boundaries.
  batch <url1> <url2>...     Batch extract content from multiple URLs concurrently.
  structured <url>           Extract metadata and CSS-selector schema JSON from a URL.
  maps <query> [location]     Discover local B2B prospects via the Google Maps engine.
  enrich <url>                Enrich a company website (emails, socials, decision makers).
  enrich-batch <file>         Enrich every website listed in a JSON file ({title, website}[]).
  social <sub> ...            Read/write Facebook & Instagram through the logged-in
                              Antigravity browser bridge (127.0.0.1:8765).
  audit <url>                 SEO / conversion audit of one page (no API keys). Whole site: seo audit.
  intel --site <url> --niche <n> --loc <l>
                              Audit + Maps competitor review + deterministic growth plan.
  gtm --niche <n> [--loc <l>] Maps discovery -> enrichment -> outreach draft -> JSONL/CSV file.
                              Draft only; nothing is sent.
  antislop "<text>"           Lint copy for AI-slop patterns (also --file <path> or stdin).
  intent "<text>"             Score buying intent of a post/comment (pt-BR + EN).
  social-lookup <url>         Public profile meta tags (Instagram, LinkedIn, X); no login.
  leaders "<company>"         Who runs a company, from the official register: Companies House (UK)
                              or the Receita QSA (BR). --country UK|BR, --number, --cnpj,
                              --postcode, --site <url> (read for its number/CNPJ/postcode).
  intent-search "<query>"     Reddit buying-intent search (public .json, no key).
  watch <url|@handle>         Profile and recent posts on TikTok, Instagram, Threads, Facebook or X
                              (--platform for a bare handle, --limit N). Logged-in sites via the Chrome bridge.
  tiktok profile @handle      Recent videos of a public TikTok profile (yt-dlp, then a clean browser).
  tiktok trends               TikTok Creative Center trends for a region (headless browser).
  geo analyze <file...>       AI search (GEO) report from saved ChatGPT captures: fan-out queries,
                              cited and dropped pages, placement targets. --config <brand.json>.
  geo bots <url|domain>       Which AI crawlers robots.txt lets in, llms.txt, --js for JS-only text.
  seo audit <url>             Technical SEO audit of one site: status codes, redirects, titles,
                              descriptions, canonicals, hreflang, internal links, orphans, sitemaps.
  seo vitals <url>            Core Web Vitals (field and lab) from the PageSpeed Insights API.
  daemon <start|stop|status>  Manage the Maps scraper web-mode daemon (127.0.0.1 only).
  serve                       Start the MCP server (stdio or SSE HTTP transport).
  --help, -h                  Show this help text.
  --version, -v               Show version number.
  --no-escalate               Never retry a fast fetch blocked by anti-bot in the stealth browser.
                              The CLI escalates by default (LOOKACRAWLER_AUTO_STEALTH=1); the
                              library and MCP server do not unless that env var is set.

Options for 'extract':
  --mode <fast|deep>          Extraction mode: fast (fetch) or deep (Playwright browser). Default: fast
  --selector <css>            CSS selector to target specific DOM element.
  --link-format <fmt>         Link format: inline, references, or strip (default: inline)
  --image-mode <mode>         Image mode: markdown, alt_only, or ignore (default: markdown)
  --output, -o <file>         Write output directly to a file instead of stdout.
  --proxy <url>               HTTP/SOCKS5 proxy URL.
  --max-retries <n>           Maximum retry attempts (default: 3).
  --json                      Output formatted JSON response with statistics.
  --jina-format               Output Jina Reader-compatible metadata headers.
  --no-cache                  Bypass local SQLite cache.

Options for 'map' / 'crawl':
  --ignore-robots             Do not apply robots.txt Disallow/Allow rules (respected by default).

Options for 'contacts':
  --no-deep                   Skip crawling linked contact/about subpages.
  --concurrency <n>           With several URLs: sites scanned in parallel (default 4, max 8).
                              Several URLs print a JSON array; failures come back as { url, error }.
  --output, -o <file>         Write JSON output to a file.

Options for 'maps':
  --email                     Let the scraper extract public emails (slower).
  --reviews                   Also fetch extra reviews (maps; ~+20s per query).
  --location <text>           Location passed to the Maps engine.
  --limit <n>                 Maximum leads (default: 20).
  --lang <code>               Language for categories and labels (default: pt).

Options for 'enrich-batch':
  --concurrency <n>           Parallel enrichments (default: 3).
  --mode <fast|deep>          Crawl mode (default: fast).
  --output, -o <file>         Write JSON array to a file.

Subcommands for 'social':
  doctor                      Bridge + login state of open tabs (never navigates).
  fb-search "<query>"         Search Facebook posts.
  fb-posts <group|page url>   Posts (and their comments) of a group or page.
  --no-comments               Skip opening each post for its comments (fb-posts).
  ig-comments <post url>      Comments of an Instagram post.
  ig-comment <post url> "<text>"  Comment on a post; dry run unless --live.
  --reply-to <comment id>     Reply to that comment (ig-comment).
  --live                      Actually publish (ig-comment). Default: dry run.
  --limit <n>                 Maximum rows.
  --output, -o <file>         Write JSON output to a file.

Options for 'audit':
  --name <company>            Company name (default: taken from <title>).
  --mode <fast|deep>          Fetch mode (default: fast).
  --output, -o <file>         Write JSON output to a file.

Options for 'seo audit':
  --max-pages <n>             Page budget (default: 100, max 1000).
  --max-depth <n>             Link depth from the start URL (default: 5).
  --include <pattern>         Crawl only URLs containing this (* is a wildcard).
  --exclude <pattern>         Skip URLs containing this.
  --ignore-robots             Skip robots.txt rules on the start host and its www twin (Sitemap: lines
                              are still read; other hosts are still asked). Only for a site you own.
  --limit <n>                 Rows per table (default: 15).
  --format <md|json>          Markdown report (default) or one JSON envelope.
  --output, -o <file>         Write the report to a file.

Options for 'seo vitals':
  --strategy <mobile|desktop> Device to test (default: mobile).
  --format <md|json>          Markdown report (default) or one JSON envelope.
  Key: LOOKACRAWLER_PAGESPEED_KEY (Google Cloud API key, PageSpeed Insights API enabled).
  Calls without a key are often refused with HTTP 429.

Options for 'intel':
  --site <url>                Your (or your client's) website. Required.
  --niche <text>              Business niche, e.g. "dental clinic". Required.
  --loc <text>                Location for the competitor search.
  --limit <n>                 Competitors to review (default: 3).
  --locale <pt|en>            Language of the plan (default: pt).
  --name <company>            Company name override.
  --output, -o <file>         Write JSON output to a file.

Options for 'gtm':
  --niche <text>              Business niche to search. Required.
  --loc <text>                Location.
  --limit <n>                 Leads to process (default: 5).
  --offer <text>              What you offer, in one phrase, used in the draft.
  --locale <pt|en|auto>       Draft language (default: auto, from the lead's country).
  --mode <fast|deep>          Enrichment crawl mode (default: fast).
  --out <file>                Sink: .csv (formula-safe) or anything else as JSONL.

Options for 'antislop' / 'intent':
  --file <path>               Read the text from a file (otherwise args, then stdin).
  --lang <pt|en|auto>         antislop language rules (default: auto).
  --vertical <name>           intent lexicon: generic (default) or car.
  --region <a,b>              intent: places that raise the score when mentioned.

Options for 'intent-search':
  --subreddit <name>          Restrict to one subreddit.
  --limit <n>                 Maximum posts (default: 5, max 25).

Options for 'tiktok':
  --limit <n>                 profile: maximum videos (default: 20, max 100).
  --region <CC>               trends: two-letter region (default: BR).
  --period <7|30>             trends: days (default: 7).
  --kind <hashtag|video>      trends: list kind (default: hashtag). song/creator are not
                              published by Creative Center without login.
                              Output: {ok:true,source,items} or {ok:false,status:"blocked"|"error",reason};
                              exit code 1 when ok is false.

Options for 'geo':
  --config <file>             analyze: brand config JSON (brand, competitors, market, prompts).
  --format <md|json>          analyze: Markdown report (default) or the JSON data.
  --limit <n>                 analyze: rows per table (default: 15).
  --max-age <days>            analyze: refetch pages older than this (default: 7).
  --detail                    analyze: include the answer text of each capture.
  --no-fetch                  analyze: report from stored pages only, no network.
  --js                        bots: compare fast and rendered text (opens a browser).
                              Failures print {ok:false,status,...}; exit code 1.

Options for 'daemon':
  --port <n>                  Daemon port (default: 8088).

Options for 'places':
  --limit <n>                 Maximum places to return (default: 5).
  --csv                       Output as formula-injection-safe CSV instead of JSON.
  --excel                     CSV for Excel pt-BR (BOM, ";" delimiter, decimal comma). Implies --csv.
  --output, -o <file>         Write output to a file.

Options for 'map':
  --max-urls <n>              Maximum discovered URLs to return (default: 1000).
  --include <pattern>         Only URLs containing pattern (* = wildcard).
  --exclude <pattern>         Ignore URLs containing pattern (* = wildcard).
  --output, -o <file>         Write JSON output to a file.

Options for 'crawl':
  --max-depth <n>             Maximum crawl recursion depth (default: 2).
  --max-pages <n>             Maximum pages to crawl (default: 10).
  --mode <fast|deep>          Extraction mode: fast or deep (default: fast).
  --link-format <fmt>         Link format: inline, references, or strip (default: inline)
  --image-mode <mode>         Image mode: markdown, alt_only, or ignore (default: markdown)
  --concurrency <n>           Parallel page crawl concurrency limit (default: 3).
  --include <pattern>         Allowed URL pattern (substring, * = wildcard).
  --exclude <pattern>         Forbidden URL pattern (substring, * = wildcard).
  --output, -o <file>         Write JSON output to a file.

Options for 'batch':
  --mode <fast|deep>          Extraction mode (default: fast).
  --concurrency <n>           Parallel worker limit (default: 3).
  --selector <css>            CSS selector filter.
  --output, -o <file>         Write JSON output to a file.

Options for 'structured':
  --schema '<json>'           Key-value map of property names to CSS selectors.
  --no-metadata               Exclude OpenGraph / publication metadata.
  --mode <fast|deep>          Extraction mode (default: fast).
  --output, -o <file>         Write JSON output to a file.

Options for 'serve':
  --transport <stdio|sse>     MCP server transport (default: stdio).
  --port <number>             Port for SSE server (default: 3000).

Examples:
  lookacrawler extract https://news.ycombinator.com --mode fast
  lookacrawler extract https://example.com --link-format references --image-mode alt_only
  lookacrawler map https://example.com --max-urls 500
  lookacrawler crawl https://example.com --max-depth 2 --max-pages 10 --link-format references
  lookacrawler batch https://example.com https://news.ycombinator.com --concurrency 2
  lookacrawler structured https://example.com --schema '{"title":"h1","link":"a"}'
  lookacrawler audit https://example.com
  lookacrawler antislop "Vamos mergulhar no cenário atual"
  lookacrawler gtm --niche "dental clinic" --loc Goiania --limit 5 --out leads.jsonl
  lookacrawler serve --transport sse --port 3000
`);
}

async function runCli() {
  const args = process.argv.slice(2);

  if (args.length === 0 || args.includes("--help") || args.includes("-h")) {
    showHelp();
    process.exit(0);
  }

  if (args.includes("--version") || args.includes("-v")) {
    console.log(`v${VERSION}`);
    process.exit(0);
  }

  const command = args[0];

  // --no-escalate also reaches `serve`; the CLI-only default (below) does not.
  if (args.includes("--no-escalate")) process.env.LOOKACRAWLER_AUTO_STEALTH = "0";

  if (command === "serve") {
    // Forward to index.ts server
    await import("./index.js");
    return "serve";
  }

  if (command === "init") {
    await (await import("./init.js")).runInitCli(args);
    return;
  }

  // ponytail: one env var gates both escalation sites (extractFast, enrich's home fetch).
  process.env.LOOKACRAWLER_AUTO_STEALTH ??= "1";

  const positionalUrls = getPositionalArgs(args, command);

  if (command === "extract") {
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URL for 'extract' command.");
      process.exit(1);
    }
    const url = positionalUrls[0];

    const modeArg = getOption(args, "--mode") || "fast";
    const mode = modeArg === "deep" ? "deep" : "fast";
    const selector = getOption(args, "--selector") || getOption(args, "--css-selector");
    const linkFormat = (getOption(args, "--link-format") as "inline" | "references" | "strip") || "inline";
    const imageMode = (getOption(args, "--image-mode") as "markdown" | "alt_only" | "ignore") || "markdown";
    const outputFile = getOption(args, "--output") || getOption(args, "-o");
    const proxy = getOption(args, "--proxy");
    const maxRetries = getOption(args, "--max-retries") ? parseInt(getOption(args, "--max-retries")!, 10) : 3;
    const isJson = args.includes("--json");
    const jinaFormat = args.includes("--jina-format");
    const noCache = args.includes("--no-cache");
    const { extractFast, extractDeep } = await import("./extractor.js");
    const { buildCacheKey, getCachedPage, setCachedPage } = await import("./cache.js");
    const { validateTargetUrl } = await import("./security.js");

    const cacheKey = buildCacheKey({ url, mode, cssSelector: selector, linkFormat, imageMode });
    if (!noCache && !proxy) {
      const cached = getCachedPage(cacheKey);
      if (cached !== null) {
        if (outputFile) {
          await writeFile(outputFile, isJson ? JSON.stringify({ url, mode, cached: true, content: cached }, null, 2) : cached, "utf8");
          console.log(`Output saved to ${outputFile}`);
        } else if (isJson) {
          console.log(JSON.stringify({ url, mode, cached: true, content: cached }, null, 2));
        } else {
          console.log(jinaFormat ? formatJinaReader(url, cached) : cached);
        }
        return;
      }
    }

    try {
      await validateTargetUrl(url);
      const markdown = mode === "deep"
        ? await extractDeep({ url, cssSelector: selector, proxy, maxRetries, linkFormat, imageMode })
        : await extractFast({ url, cssSelector: selector, proxy, maxRetries, linkFormat, imageMode });

      if (!noCache && !proxy) {
        setCachedPage(cacheKey, markdown);
      }

      if (outputFile) {
        await writeFile(outputFile, isJson ? JSON.stringify({ url, mode, cached: false, content: markdown, byteLength: Buffer.byteLength(markdown, "utf8") }, null, 2) : markdown, "utf8");
        console.log(`Output saved to ${outputFile}`);
      } else if (isJson) {
        console.log(JSON.stringify({ url, mode, cached: false, content: markdown, byteLength: Buffer.byteLength(markdown, "utf8") }, null, 2));
      } else {
        console.log(jinaFormat ? formatJinaReader(url, markdown) : markdown);
      }
    } catch (err: any) {
      // --json callers parse stdout: give them the same envelope as the tiktok
      // commands instead of a bare stderr line.
      if (isJson) console.log(JSON.stringify(failureEnvelope(err, { url, mode }), null, 2));
      else console.error(`Extraction error: ${err.message || err}`);
      process.exitCode = 1;
    }
    return;
  }

  if (command === "contacts") {
    const { extractContacts } = await import("./contacts.js");
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URL for 'contacts' command.");
      process.exit(1);
    }
    const deepScan = !args.includes("--no-deep");
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    try {
      let result: unknown;
      if (positionalUrls.length === 1) {
        result = await extractContacts({ url: positionalUrls[0], deepScan });
      } else {
        // Many sites in one process: no per-site startup, bounded parallelism.
        // A failing site yields { url, error } instead of aborting the batch.
        const concurrency = Math.max(1, Math.min(8, parseInt(getOption(args, "--concurrency") || "4", 10) || 4));
        const out: unknown[] = new Array(positionalUrls.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(concurrency, positionalUrls.length) }, async () => {
          while (next < positionalUrls.length) {
            const i = next++;
            try {
              out[i] = await extractContacts({ url: positionalUrls[i], deepScan });
            } catch (err: any) {
              out[i] = { url: positionalUrls[i], error: String(err?.message || err) };
            }
          }
        }));
        result = out;
      }
      const outputJson = JSON.stringify(result, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Contacts output saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Contacts extraction error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "social") {
    const social = await import("./social.js");
    const valueFlags = new Set(["--limit", "--reply-to", "--output", "-o"]);
    const pos: string[] = [];
    for (let i = 1; i < args.length; i++) {
      if (valueFlags.has(args[i])) { i++; continue; }
      if (!args[i].startsWith("-")) pos.push(args[i]);
    }
    const [sub, a1 = "", a2 = ""] = pos;
    const limit = Number(getOption(args, "--limit")) || undefined;
    const outputFile = getOption(args, "--output") || getOption(args, "-o");
    const run: Record<string, () => Promise<unknown>> = {
      doctor: () => social.socialDoctor(),
      "fb-search": () => social.fbSearch(a1, limit),
      "fb-posts": () => social.fbPosts(a1, limit, { comments: !args.includes("--no-comments") }),
      "ig-comments": () => social.igComments(a1, limit),
      "ig-comment": () => social.igComment(a1, a2, { replyTo: getOption(args, "--reply-to"), live: args.includes("--live") }),
    };
    if (!sub || !run[sub]) {
      console.error(`Error: social subcommand must be one of: ${Object.keys(run).join(", ")}`);
      process.exit(1);
    }
    try {
      const outputJson = JSON.stringify(await run[sub](), null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Social output saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Social error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "places") {
    const { searchPlaces } = await import("./places.js");
    if (positionalUrls.length === 0) {
      console.error("Error: Missing search query for 'places' command.");
      process.exit(1);
    }
    const query = positionalUrls.join(" ");
    const limit = getOption(args, "--limit") ? parseInt(getOption(args, "--limit")!, 10) : 5;
    const isExcel = args.includes("--excel");
    const isCsv = isExcel || args.includes("--csv");
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    try {
      const result = await searchPlaces({ query, limit });
      let outputText: string;
      if (isCsv) {
        const headers = ["Title", "Address", "Phone", "Website", "Rating", "ReviewCount", "Latitude", "Longitude", "URL"];
        const rows = result.places.map((p) => [
          p.title, p.address ?? "", p.phone ?? "", p.website ?? "",
          p.rating ?? "", p.reviewCount ?? "", p.latitude ?? "", p.longitude ?? "", p.url ?? "",
        ]);
        outputText = toSafeCsv(headers, rows, isExcel ? EXCEL_PT_BR : {});
      } else {
        outputText = JSON.stringify(result, null, 2);
      }

      if (outputFile) {
        await writeFile(outputFile, outputText, "utf8");
        console.log(`Places result saved to ${outputFile}`);
      } else {
        console.log(outputText);
      }
    } catch (err: any) {
      console.error(`Places search error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "maps") {
    const { discoverLocalLeads } = await import("./maps-bridge.js");
    const query = positionalUrls[0];
    const location = positionalUrls[1] || getOption(args, "--location");
    const limit = parseInt(getOption(args, "--limit") || "20", 10);
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    if (!query) {
      console.error("Error: search query is required (e.g. lookacrawler maps 'clinica odontologica' 'Goiania')");
      process.exit(1);
    }

    try {
      const res = await discoverLocalLeads(query, {
        location,
        limit,
        fastMode: args.includes("--fast-mode"),
        extractEmails: args.includes("--email"),
        extraReviews: args.includes("--reviews"),
        lang: getOption(args, "--lang"),
      });
      // A failed run (missing scraper, timeout, scraper error) also comes back
      // with total 0; printing "Found 0 leads" hid it as "no businesses here".
      if (!res.success) {
        console.error(`Maps discovery error: ${res.error || "search failed"}`);
        process.exit(1);
      }
      const outputJson = JSON.stringify(res, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Found ${res.total} leads. Saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Maps discovery error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "enrich") {
    const { deepEnrichLead } = await import("./enrichment-bridge.js");
    if (positionalUrls.length === 0) {
      console.error("Error: URL is required (e.g. lookacrawler enrich https://example.com)");
      process.exit(1);
    }

    const url = positionalUrls[0];
    const title = getOption(args, "--title") || url;
    const mode = getOption(args, "--mode") === "deep" ? "deep" : "fast";
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    try {
      const res = await deepEnrichLead({ title, web_site: url }, { mode });
      const outputJson = JSON.stringify(res, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Enrichment ${res.enrichmentSuccess ? "complete" : `failed (${res.status})`}. Saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
      // The JSON still carries the partial data; the exit code tells scripts it failed.
      if (!res.enrichmentSuccess) process.exitCode = 1;
    } catch (err: any) {
      console.error(`Enrichment error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "enrich-batch") {
    const { deepEnrichLead } = await import("./enrichment-bridge.js");
    if (positionalUrls.length === 0) {
      console.error("Error: JSON file is required (e.g. lookacrawler enrich-batch leads.json)");
      process.exit(1);
    }
    const inputFile = positionalUrls[0];
    const mode = getOption(args, "--mode") === "deep" ? "deep" : "fast";
    const concurrency = Math.max(1, parseInt(getOption(args, "--concurrency") || "3", 10));
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    let leads: Array<{ title: string; website: string }>;
    try {
      const parsed = JSON.parse(await readFile(inputFile, "utf8"));
      leads = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.leads) ? parsed.leads : [];
      if (leads.length === 0) throw new Error("no leads found (expected a JSON array of {title, website})");
    } catch (err: any) {
      console.error(`Input error: ${err.message || err}`);
      process.exit(1);
      return;
    }

    // Bounded worker pool. A plain `for await` serialised every site; each
    // enrichment is one network round trip, so 20 leads took 20x the time of
    // the slowest. ponytail: fixed concurrency, no queue/retry layer.
    const results: unknown[] = new Array(leads.length);
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, leads.length) }, async () => {
        while (cursor < leads.length) {
          const i = cursor++;
          const lead = leads[i];
          results[i] = await deepEnrichLead(
            { title: lead.title || lead.website, web_site: lead.website },
            { mode }
          );
        }
      })
    );

    const outputJson = JSON.stringify(results, null, 2);
    if (outputFile) {
      await writeFile(outputFile, outputJson, "utf8");
      console.log(`Enriched ${results.length} leads. Saved to ${outputFile}`);
    } else {
      console.log(outputJson);
    }
    return;
  }

  if (command === "map") {
    const { mapWebsite } = await import("./crawler.js");
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URL for 'map' command.");
      process.exit(1);
    }
    const url = positionalUrls[0];
    const maxUrls = getOption(args, "--max-urls") ? parseInt(getOption(args, "--max-urls")!, 10) : 1000;
    const includePattern = getOption(args, "--include");
    const excludePattern = getOption(args, "--exclude");
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    try {
      const result = await mapWebsite({
        url,
        maxUrls,
        ignoreRobots: args.includes("--ignore-robots"),
        includePatterns: includePattern ? [includePattern] : undefined,
        excludePatterns: excludePattern ? [excludePattern] : undefined,
      });

      const outputJson = JSON.stringify(result, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Map result with ${result.urls.length} URLs saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Map error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "crawl") {
    const { crawlWebsite } = await import("./crawler.js");
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URL for 'crawl' command.");
      process.exit(1);
    }
    const url = positionalUrls[0];
    const maxDepth = getOption(args, "--max-depth") ? parseInt(getOption(args, "--max-depth")!, 10) : 2;
    const maxPages = getOption(args, "--max-pages") ? parseInt(getOption(args, "--max-pages")!, 10) : 10;
    const modeArg = getOption(args, "--mode") || "fast";
    const mode = modeArg === "deep" ? "deep" : "fast";
    const linkFormat = (getOption(args, "--link-format") as "inline" | "references" | "strip") || "inline";
    const imageMode = (getOption(args, "--image-mode") as "markdown" | "alt_only" | "ignore") || "markdown";
    const concurrency = getOption(args, "--concurrency") ? parseInt(getOption(args, "--concurrency")!, 10) : 3;
    const includePattern = getOption(args, "--include");
    const excludePattern = getOption(args, "--exclude");
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    try {
      const result = await crawlWebsite({
        startUrl: url,
        maxDepth,
        maxPages,
        mode,
        linkFormat,
        imageMode,
        concurrency,
        ignoreRobots: args.includes("--ignore-robots"),
        includePatterns: includePattern ? [includePattern] : undefined,
        excludePatterns: excludePattern ? [excludePattern] : undefined,
      });

      const outputJson = JSON.stringify(result, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Crawl completed: ${result.totalPagesCrawled} pages crawled, saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Crawl error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "batch") {
    const { batchExtract } = await import("./extractor.js");
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URLs for 'batch' command.");
      process.exit(1);
    }

    const modeArg = getOption(args, "--mode") || "fast";
    const mode = modeArg === "deep" ? "deep" : "fast";
    const concurrency = getOption(args, "--concurrency") ? parseInt(getOption(args, "--concurrency")!, 10) : 3;
    const selector = getOption(args, "--selector");
    const outputFile = getOption(args, "--output") || getOption(args, "-o");

    try {
      const result = await batchExtract({ urls: positionalUrls, mode, concurrency, cssSelector: selector });
      const outputJson = JSON.stringify(result, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Batch output saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Batch extraction error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "structured") {
    const { extractStructured } = await import("./extractor.js");
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URL for 'structured' command.");
      process.exit(1);
    }
    const url = positionalUrls[0];

    const modeArg = getOption(args, "--mode") || "fast";
    const mode = modeArg === "deep" ? "deep" : "fast";
    const rawSchema = getOption(args, "--schema");
    const outputFile = getOption(args, "--output") || getOption(args, "-o");
    let schema: Record<string, string> | undefined;
    if (rawSchema) {
      try {
        schema = JSON.parse(rawSchema);
      } catch {
        console.error("Error: Invalid JSON schema string.");
        process.exit(1);
      }
    }
    const includeMetadata = !args.includes("--no-metadata");

    try {
      const result = await extractStructured({ url, mode, schema, includeMetadata });
      const outputJson = JSON.stringify(result, null, 2);
      if (outputFile) {
        await writeFile(outputFile, outputJson, "utf8");
        console.log(`Structured output saved to ${outputFile}`);
      } else {
        console.log(outputJson);
      }
    } catch (err: any) {
      console.error(`Structured extraction error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "antislop" || command === "intent") {
    const text = (positionalUrls.join(" ") || (await readTextInput(args))).trim();
    if (!text) {
      console.error(`Error: Missing text for '${command}' (pass it as an argument, --file <path>, or on stdin).`);
      process.exit(1);
    }
    try {
      if (command === "antislop") {
        const lang = getOption(args, "--lang") || "auto";
        if (lang !== "pt" && lang !== "en" && lang !== "auto") throw new Error("--lang must be pt, en or auto");
        const { lintAntiSlop } = await import("./anti-slop-linter.js");
        console.log(JSON.stringify(lintAntiSlop(text, lang), null, 2));
      } else {
        const { scorePurchaseIntent } = await import("./purchase-intent.js");
        const regions = (getOption(args, "--region") || "").split(",").map((r) => r.trim()).filter(Boolean);
        console.log(JSON.stringify(scorePurchaseIntent(text, getOption(args, "--vertical"), regions), null, 2));
      }
    } catch (err: any) {
      console.error(`${command} error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "leaders") {
    const name = positionalUrls.join(" ").trim() || undefined;
    const input = {
      name,
      country: getOption(args, "--country"),
      number: getOption(args, "--number"),
      cnpj: getOption(args, "--cnpj"),
      postcode: getOption(args, "--postcode"),
      site: getOption(args, "--site"),
    };
    const empty = ["--country", "--number", "--cnpj", "--postcode", "--site"].find((f) => args.includes(f) && !getOption(args, f));
    if (empty) {
      console.error(`Error: ${empty} needs a value.`);
      process.exit(1);
    }
    if (!name && !input.number && !input.cnpj && !input.site) {
      console.error("Error: 'leaders' needs a company name, --number, --cnpj or --site.");
      process.exit(1);
    }
    const { findCompanyLeaders } = await import("./company-leaders.js");
    const result = await findCompanyLeaders(input);
    await emitJson(args, result, "Leaders output");
    if (result.status === "invalid_input" || result.status === "unsupported_country") process.exit(2);
    return;
  }

  if (command === "social-lookup" || command === "intent-search") {
    const input = positionalUrls.join(" ");
    if (!input) {
      console.error(`Error: Missing ${command === "social-lookup" ? "profile URL" : "query"} for '${command}' command.`);
      process.exit(1);
    }
    try {
      const pub = await import("./social-public.js");
      const result = command === "social-lookup"
        ? await pub.lookupSocialProfile(input)
        : await pub.searchRedditIntent(input, {
            subreddit: getOption(args, "--subreddit"),
            limit: Number(getOption(args, "--limit")) || undefined,
          });
      await emitJson(args, result, "Social output");
    } catch (err: any) {
      console.error(`${command} error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "watch") {
    const { watchSocial } = await import("./watch.js");
    const result = await watchSocial(positionalUrls[0] || "", {
      platform: getOption(args, "--platform"),
      limit: Number(getOption(args, "--limit")) || undefined,
    });
    await emitJson(args, result, "Watch output");
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === "tiktok") {
    const tt = await import("./tiktok.js");
    const [sub, target = ""] = positionalUrls;
    const result =
      sub === "profile"
        ? await tt.tiktokProfile(target, { limit: Number(getOption(args, "--limit")) || undefined })
        : sub === "trends"
          ? await tt.tiktokTrends({
              region: getOption(args, "--region"),
              period: getOption(args, "--period") ? Number(getOption(args, "--period")) : undefined,
              kind: getOption(args, "--kind") as any,
            })
          : { ok: false as const, status: "error" as const, reason: "usage: lookacrawler tiktok profile @handle [--limit N] | tiktok trends [--region BR] [--period 7|30] [--kind hashtag|video]" };
    await emitJson(args, result, "TikTok output");
    if (!result.ok) process.exit(1);
    return;
  }

  if (command === "geo") {
    const [sub, ...rest] = positionalUrls;
    if (sub === "analyze") {
      const { analyze } = await import("./geo/analyze.js");
      const format = getOption(args, "--format") === "json" ? "json" : "md";
      const result = await analyze({
        files: rest,
        config: getOption(args, "--config") || "",
        format,
        limit: Number(getOption(args, "--limit")) || undefined,
        maxAgeDays: getOption(args, "--max-age") !== undefined ? Number(getOption(args, "--max-age")) : undefined,
        detail: args.includes("--detail"),
        fetch: !args.includes("--no-fetch"),
      });
      if (!result.ok) {
        await emitJson(args, result, "GEO output");
        process.exit(1);
      }
      // Markdown goes out raw: escaped inside JSON it costs more tokens and reads worse.
      if (result.format === "md") await emitText(args, result.report, "GEO report");
      else await emitJson(args, { ok: true, data: result.data, skipped: result.skipped, persistent: result.persistent }, "GEO output");
      return;
    }
    if (sub === "bots" && rest[0]) {
      const { checkAiBots } = await import("./geo/bots.js");
      const result = await checkAiBots(rest[0], { js: args.includes("--js") });
      await emitJson(args, result, "GEO output");
      if (!result.ok) process.exit(1);
      return;
    }
    await emitJson(args, { ok: false, status: "error", reason: "usage: lookacrawler geo analyze <file...> --config <brand.json> | geo bots <url|domain> [--js]" }, "GEO output");
    process.exit(1);
  }

  if (command === "seo") {
    const [sub, target] = positionalUrls;
    const format = getOption(args, "--format") === "json" ? "json" : "md";
    const num = (flag: string) => (getOption(args, flag) !== undefined ? Number(getOption(args, flag)) : undefined);
    // JSON goes out minified: the envelope is for programs, the Markdown is for reading.
    const emitEnvelope = (value: unknown) => emitText(args, `${JSON.stringify(value)}\n`, "SEO output");
    if (sub === "audit" && target) {
      const { runSeoAudit } = await import("./seo/audit.js");
      const { renderAuditMarkdown } = await import("./seo/report.js");
      const include = getOption(args, "--include");
      const exclude = getOption(args, "--exclude");
      const result = await runSeoAudit({
        url: target,
        maxPages: num("--max-pages"),
        maxDepth: num("--max-depth"),
        include: include ? [include] : undefined,
        exclude: exclude ? [exclude] : undefined,
        ignoreRobots: args.includes("--ignore-robots"),
        limit: num("--limit"),
      });
      if (!result.ok) {
        await emitEnvelope(result);
        process.exit(1);
      }
      if (format === "md") await emitText(args, renderAuditMarkdown(result.data), "SEO report");
      else await emitEnvelope(result);
      return;
    }
    if (sub === "vitals" && target) {
      const { runVitals, renderVitalsMarkdown } = await import("./seo/vitals.js");
      const result = await runVitals({ url: target, strategy: getOption(args, "--strategy") });
      if (!result.ok) {
        await emitEnvelope(result);
        process.exit(1);
      }
      if (format === "md") await emitText(args, renderVitalsMarkdown(result.data), "Vitals report");
      else await emitEnvelope(result);
      return;
    }
    await emitEnvelope({ ok: false, status: "invalid_input", reason: "usage: lookacrawler seo audit <url> [--max-pages N] [--max-depth N] | seo vitals <url> [--strategy mobile|desktop]" });
    process.exit(1);
  }

  if (command === "daemon") {
    const { getMapsDaemonStatus, startMapsDaemon, stopMapsDaemon } = await import("./maps-daemon.js");
    const sub = positionalUrls[0];
    const port = parseInt(getOption(args, "--port") || "8088", 10);
    if (!["start", "stop", "status"].includes(sub) || !(port > 0 && port < 65536)) {
      console.error("Error: usage: lookacrawler daemon <start|stop|status> [--port <n>]");
      process.exit(1);
    }
    try {
      if (sub === "start") console.log(JSON.stringify(await startMapsDaemon({ port }), null, 2));
      else if (sub === "stop") {
        const res = await stopMapsDaemon(port);
        console.log(JSON.stringify(res, null, 2));
        if (!res.stopped) process.exit(1);
      } else console.log(JSON.stringify(await getMapsDaemonStatus(port), null, 2));
    } catch (err: any) {
      console.error(`Daemon error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "audit") {
    if (positionalUrls.length === 0) {
      console.error("Error: Missing target URL for 'audit' command.");
      process.exit(1);
    }
    try {
      const { validateTargetUrl } = await import("./security.js");
      const { auditCompanyWebsite } = await import("./competitor-intelligence.js");
      await validateTargetUrl(positionalUrls[0]);
      const audit = await auditCompanyWebsite(positionalUrls[0], {
        companyName: getOption(args, "--name"),
        mode: getOption(args, "--mode") === "deep" ? "deep" : "fast",
      });
      await emitJson(args, audit, "Audit");
    } catch (err: any) {
      console.error(`Audit error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "intel") {
    const site = getOption(args, "--site");
    const niche = getOption(args, "--niche");
    const loc = getOption(args, "--loc");
    if (!site || !niche || !loc) {
      console.error("Error: usage: lookacrawler intel --site <url> --niche <niche> --loc <location> [--limit <n>] [--locale pt|en]");
      process.exit(1);
    }
    try {
      const { runGrowthEngine } = await import("./growth-planner.js");
      const locale = getOption(args, "--locale") === "en" ? "en" : "pt";
      const result = await runGrowthEngine({
        websiteUrl: site,
        companyName: getOption(args, "--name"),
        niche,
        location: loc,
        maxCompetitors: Number(getOption(args, "--limit")) || 3,
        locale,
      });
      await emitJson(args, result, "Intel");
    } catch (err: any) {
      console.error(`Intel error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  if (command === "gtm") {
    const niche = getOption(args, "--niche");
    if (!niche) {
      console.error("Error: usage: lookacrawler gtm --niche <niche> [--loc <location>] [--limit <n>] [--out <file.jsonl|.csv>]");
      process.exit(1);
    }
    const localeArg = getOption(args, "--locale");
    try {
      const { runGtmPipeline, writeGtmSink } = await import("./gtm-pipeline.js");
      const result = await runGtmPipeline({
        niche,
        location: getOption(args, "--loc"),
        limit: Number(getOption(args, "--limit")) || 5,
        offer: getOption(args, "--offer"),
        locale: localeArg === "pt" || localeArg === "en" ? localeArg : "auto",
        mode: getOption(args, "--mode") === "deep" ? "deep" : "fast",
      });
      const sink = getOption(args, "--out");
      if (sink) {
        await writeGtmSink(sink, result.items);
        console.log(`GTM: ${result.items.length} of ${result.totalDiscovered} leads drafted (${result.totalEnriched} enriched). Saved to ${sink}`);
      } else {
        console.log(JSON.stringify(result, null, 2));
      }
    } catch (err: any) {
      console.error(`GTM error: ${err.message || err}`);
      process.exit(1);
    }
    return;
  }

  console.error(`Unknown command: ${command}. Use --help for usage details.`);
  process.exit(1);
}

function getPositionalArgs(args: string[], command: string): string[] {
  const flagsWithValue = new Set([
    "--mode",
    "--selector",
    "--css-selector",
    "--link-format",
    "--image-mode",
    "--output",
    "-o",
    "--proxy",
    "--max-retries",
    "--max-urls",
    "--max-depth",
    "--max-pages",
    "--include",
    "--exclude",
    "--concurrency",
    "--schema",
    "--transport",
    "--port",
    "--host",
    "--location",
    "--lang",
    "--limit",
    "--title",
    "--file",
    "--vertical",
    "--region",
    "--site",
    "--country",
    "--number",
    "--cnpj",
    "--postcode",
    "--niche",
    "--loc",
    "--out",
    "--offer",
    "--locale",
    "--name",
    "--subreddit",
    "--period",
    "--kind",
    "--platform",
    "--config",
    "--format",
    "--max-age",
    "--strategy",
  ]);

  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === command && positional.length === 0 && i === 0) {
      continue;
    }
    if (flagsWithValue.has(arg)) {
      i++; // skip next argument (it's the flag value)
      continue;
    }
    if (arg.startsWith("-")) {
      continue;
    }
    positional.push(arg);
  }
  return positional;
}

/** Text for antislop/intent when it was not given as an argument: --file, else piped stdin. */
async function readTextInput(args: string[]): Promise<string> {
  const file = getOption(args, "--file");
  if (file) return readFile(file, "utf8");
  return process.stdin.isTTY ? "" : Bun.stdin.text();
}

/** JSON to --output/-o when given, otherwise stdout. */
async function emitJson(args: string[], value: unknown, label: string): Promise<void> {
  const json = JSON.stringify(value, null, 2);
  const outputFile = getOption(args, "--output") || getOption(args, "-o");
  if (outputFile) {
    await writeFile(outputFile, json, "utf8");
    console.log(`${label} saved to ${outputFile}`);
  } else {
    console.log(json);
  }
}

async function emitText(args: string[], text: string, label: string): Promise<void> {
  const outputFile = getOption(args, "--output") || getOption(args, "-o");
  if (outputFile) {
    await writeFile(outputFile, text, "utf8");
    console.log(`${label} saved to ${outputFile}`);
  } else {
    process.stdout.write(text);
  }
}

function getOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] && !args[i + 1].startsWith("-")) {
      return args[i + 1];
    }
    if (args[i].startsWith(`${flag}=`)) {
      return args[i].slice(flag.length + 1);
    }
  }
  return undefined;
}

async function main() {
  const outcome = await runCli();
  if (outcome === "serve") return;
  // One-shot commands: close Chromium and the egress guard, otherwise their
  // handles keep the event loop alive and the process never exits.
  const { runCleanups } = await import("./lifecycle.js");
  await runCleanups(3_000);
  // Safety net for any other stray handle; unref'd so it never delays a
  // process that is already free to exit.
  setTimeout(() => process.exit(process.exitCode ?? 0), 2_000).unref();
}

main().catch((err) => {
  console.error(err?.message || err);
  process.exit(1);
});
