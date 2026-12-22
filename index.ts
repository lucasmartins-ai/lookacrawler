import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";
import type { LinkFormat, ImageMode, PageAction } from "./extractor.js";
import { getCachedPage, setCachedPage, buildCacheKey, db } from "./cache.js";
import { validateTargetUrl } from "./security.js";
import { getMetrics, recordMetric } from "./metrics.js";
import { checkSseRequest, corsHeaders, resolveSseSecurity } from "./sse-security.js";
import pkg from "./package.json";

// The extraction pipeline (jsdom + playwright) takes ~2.5s to import. Loading it
// on first use lets the MCP handshake complete immediately, the same way the
// contacts/places/maps tools are already loaded.
const loadExtractor = () => import("./extractor.js");

const SERVER_VERSION = pkg.version;

function hasEntries(obj?: Record<string, any>): boolean {
  return Boolean(obj && Object.keys(obj).length > 0);
}

/**
 * Build a LookaCrawler MCP server with every tool, resource and prompt
 * registered. An McpServer instance serves exactly one transport, so the SSE
 * mode builds one per session; stdio builds a single one.
 */
function buildMcpServer(transport: "stdio" | "sse" = "stdio"): McpServer {
  const server = new McpServer({
    name: "lookacrawler",
    version: SERVER_VERSION,
  });


  server.registerTool(
    "extract_web_content",
    {
      description: `Extract token-optimized, clean Markdown content from a target website for LLM consumption.

What it does
Fetches a URL, strips HTML bloat (scripts, styles, inline SVGs, tracking tags, navigation, footers, redundant forms) and returns readable Markdown — cutting token usage by ~73% to 90% versus the raw page.

How to use
- Use for any web page, article, or docs you want as LLM-ready text.
- mode="fast" (default): native HTTP GET. mode="deep": headless Chrome with stealth fingerprint for JS-heavy or Cloudflare/Turnstile-protected pages.
- css_selector scopes to a single element (e.g. "main", "article", "#content").
- Pass headers/cookies for gated or geo-restricted content. Providing any of headers/cookies/proxy bypasses the SQLite cache.
- No auth required. Per-domain rate limit and retry backoff. A single URL is a user request, so robots.txt is not consulted (crawl_website and map_website respect it).

Returns
Markdown text. Cache hits are prefixed with a NOTE marker. Unsupported URLs (non-http, private IP, SSRF) fail with isError: true and a reason.`,
      inputSchema: {
        url: z.string().url().describe("Target website URL to extract content from."),
        mode: z
          .enum(["fast", "deep"])
          .default("fast")
          .describe(
            "Crawl mode: 'fast' (native HTTP fetch) or 'deep' (headless Playwright browser with JS execution)."
          ),
        css_selector: z
          .string()
          .optional()
          .describe("Optional CSS selector to scope content extraction to a specific HTML node (e.g. 'main', 'article')."),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional custom HTTP request headers key-value dictionary."),
        cookies: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional custom HTTP cookies key-value dictionary."),
        proxy: z
          .string()
          .optional()
          .describe("Optional HTTP/SOCKS5 proxy URL (e.g. 'http://proxy.example.com:8080')."),
        max_retries: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe("Maximum retry attempts for transient errors or rate limits (default: 3)."),
        link_format: z
          .enum(["inline", "references", "strip"])
          .default("inline")
          .optional()
          .describe("Link formatting: 'inline' ([text](url)), 'references' ([text][1] footnote citations at end), or 'strip' (plain text). Default: inline."),
        image_mode: z
          .enum(["ignore", "alt_only", "markdown"])
          .default("ignore")
          .optional()
          .describe("Image handling: 'ignore' (omit images), 'alt_only' (> 🖼️ *[Imagem: alt]*), or 'markdown' (![alt](src)). Default: ignore."),
        actions: z
          .array(
            z.object({
              type: z.enum(["click", "scroll", "wait", "fill"]).describe("Action type"),
              selector: z.string().max(500).optional().describe("CSS selector for click/fill"),
              direction: z.enum(["up", "down"]).optional().describe("Scroll direction"),
              pixels: z.number().int().min(0).max(20000).optional().describe("Pixels to scroll (max 20000)"),
              milliseconds: z.number().int().min(0).max(10000).optional().describe("Milliseconds to wait (max 10000)"),
              value: z.string().max(5000).optional().describe("Text value to fill into input"),
            })
          )
          .max(20)
          .optional()
          .describe("Optional pre-crawl automation actions for mode='deep' (e.g. click cookie consent, load more, scrolling)."),
      },
    },
    async ({ url, mode, css_selector, headers, cookies, proxy, max_retries, link_format, image_mode, actions }) => {
      try {
        await validateTargetUrl(url);
        const bypassCache = Boolean(hasEntries(headers) || hasEntries(cookies) || proxy || actions?.length);
        const cacheKey = buildCacheKey({
          url,
          mode,
          cssSelector: css_selector,
          variant: { link_format, image_mode },
        });
        if (!bypassCache) {
          const cached = getCachedPage(cacheKey);
          if (cached !== null) {
            recordMetric("cacheHits");
            return {
              content: [
                {
                  type: "text",
                  text: `> [!NOTE] This content was retrieved from local cache.\n\n${cached}`,
                },
              ],
            };
          }
        }

        const { extractFast, extractDeep } = await loadExtractor();
        let markdown: string;
        if (mode === "fast") {
          markdown = await extractFast({
            url,
            cssSelector: css_selector,
            headers,
            cookies,
            proxy,
            maxRetries: max_retries,
            linkFormat: link_format,
            imageMode: image_mode,
          });
        } else if (mode === "deep") {
          markdown = await extractDeep({
            url,
            cssSelector: css_selector,
            headers,
            cookies,
            proxy,
            maxRetries: max_retries,
            linkFormat: link_format,
            imageMode: image_mode,
            actions: actions as PageAction[] | undefined,
          });
        } else {
          throw new Error(`Unsupported mode: ${mode}`);
        }

        if (!bypassCache) {
          setCachedPage(cacheKey, markdown);
        }

        return {
          content: [
            {
              type: "text",
              text: markdown,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Extraction failed: ${error.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  /**
   * Define the `batch_extract_web_content` tool
   */
  server.registerTool(
    "batch_extract_web_content",
    {
      description: `Batch extract token-optimized Markdown from multiple website URLs concurrently, with aggregate token statistics.

What it does
Runs the same fast/deep pipeline as extract_web_content across an array of up to 20 URLs in parallel, then returns per-URL results plus a summary (urls attempted, succeeded, failed, total tokens, and per-page token counts).

How to use
- Use when you need many pages at once — docs, a list of product pages, a set of sources to compare.
- mode applies to every URL. concurrency (1-10) caps parallel workers; keep it modest on fast machines / low bandwidth.
- css_selector is applied to all URLs. headers/cookies/proxy apply globally to every request.
- Each URL is independent: a single failure does not abort the batch (results carry an "error" field for that URL).

Returns
Structured JSON with per-url markdown/tokens/error and aggregate totals. Incomplete or empty batches still return a valid result object.`,
      inputSchema: {
        urls: z.array(z.string().url()).min(1).max(20).describe("Array of target website URLs to extract (1-20)."),
        mode: z
          .enum(["fast", "deep"])
          .default("fast")
          .describe("Crawl mode: 'fast' (native HTTP fetch) or 'deep' (headless Playwright browser)."),
        concurrency: z
          .number()
          .int()
          .min(1)
          .max(10)
          .default(3)
          .describe("Maximum parallel HTTP/browser crawl worker concurrency (default: 3)."),
        css_selector: z
          .string()
          .optional()
          .describe("Optional CSS selector to filter DOM node across all target URLs."),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional custom HTTP request headers key-value dictionary."),
        cookies: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional custom HTTP cookies key-value dictionary."),
        proxy: z.string().optional().describe("Optional HTTP/SOCKS5 proxy URL."),
        max_retries: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe("Maximum retry attempts per URL (default: 3)."),
      },
    },
    async ({ urls, mode, concurrency, css_selector, headers, cookies, proxy, max_retries }) => {
      try {
        const { batchExtract } = await loadExtractor();
        const batchResult = await batchExtract({
          urls,
          mode,
          concurrency,
          cssSelector: css_selector,
          headers,
          cookies,
          proxy,
          maxRetries: max_retries,
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(batchResult, null, 2),
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Batch extraction failed: ${error.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  /**
   * Define the `extract_structured_data` tool
   */
  server.registerTool(
    "extract_structured_data",
    {
      description: `Extract structured JSON — page metadata (Open Graph, canonical URL, author, dates) and/or a custom CSS-selector schema — from a website.

What it does
Fetches a URL and returns a structured object. With include_metadata=true it reads Open Graph tags (og:title, og:description, og:image), the canonical URL, author, and publication/modified dates. You can also pass a schema (property name -> CSS selector) to pull specific fields (e.g. {"title": "h1", "price": ".price", "rating": "span.rating"}) into a typed object.

How to use
- Use for product listings, news/metadata, schema-driven extraction, and any time you need fields instead of prose.
- schema keys become the JSON keys; values are CSS selectors. Leave schema empty to get metadata only.
- include_metadata (default true) adds the Open Graph / author / date block. Set false for a lean result.
- include_markdown (default false) adds the page content as Markdown, scoped by css_selector.
- mode/headers/cookies/proxy behave exactly as in extract_web_content.

Returns
JSON object with the requested fields (and/or metadata). Missing selectors are omitted rather than failing the whole call. Non-http or private URLs fail with isError: true.`,
      inputSchema: {
        url: z.string().url().describe("Target website URL to extract content and metadata from."),
        schema: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional key-value map of property names to CSS selectors (e.g. { title: 'h1', price: '.price' })."),
        include_metadata: z
          .boolean()
          .default(true)
          .describe("Whether to extract Open Graph tags, canonical URL, author, and date metadata (default: true)."),
        include_markdown: z
          .boolean()
          .default(false)
          .describe("Also return the page content as Markdown (default: false)."),
        mode: z
          .enum(["fast", "deep"])
          .default("fast")
          .describe("Crawl mode: 'fast' (native fetch) or 'deep' (Playwright Chromium)."),
        css_selector: z
          .string()
          .optional()
          .describe("Optional CSS selector to scope the Markdown (only with include_markdown)."),
        headers: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional custom HTTP request headers key-value dictionary."),
        cookies: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional custom HTTP cookies key-value dictionary."),
        proxy: z.string().optional().describe("Optional HTTP/SOCKS5 proxy URL."),
        max_retries: z
          .number()
          .int()
          .min(0)
          .max(10)
          .optional()
          .describe("Maximum retry attempts (default: 3)."),
      },
    },
    async ({ url, schema, include_metadata, include_markdown, mode, css_selector, headers, cookies, proxy, max_retries }) => {
      try {
        await validateTargetUrl(url);
        const bypassCache = Boolean(hasEntries(headers) || hasEntries(cookies) || proxy);
        const cacheKey = buildCacheKey({
          url,
          mode,
          cssSelector: css_selector,
          variant: { schema, include_metadata, include_markdown },
        });
        if (!bypassCache) {
          const cached = getCachedPage(cacheKey);
          if (cached !== null) {
            recordMetric("cacheHits");
            return { content: [{ type: "text", text: cached }] };
          }
        }
        const { extractStructured } = await loadExtractor();
        const structuredResult = await extractStructured({
          url,
          mode,
          schema,
          includeMetadata: include_metadata,
          includeMarkdown: include_markdown,
          cssSelector: css_selector,
          headers,
          cookies,
          proxy,
          maxRetries: max_retries,
        });

        const output = JSON.stringify(structuredResult, null, 2);
        if (!bypassCache) setCachedPage(cacheKey, output);
        return {
          content: [
            {
              type: "text",
              text: output,
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Structured data extraction failed: ${error.message || String(error)}`,
            },
          ],
        };
      }
    }
  );

  /**
   * Define the `map_website` tool
   */
  server.registerTool(
    "map_website",
    {
      description: `Discover the architecture and page inventory of a website domain via sitemaps, robots.txt, and link graphs.
Returns a list of URLs with source and modification metadata. Useful for exploring a site before targeted crawling.`,
      inputSchema: {
        url: z.string().url().describe("Target website URL or domain root (e.g. 'https://example.com')."),
        max_links: z.number().int().min(1).max(500).default(100).optional().describe("Maximum number of links to discover (default: 100)."),
        ignore_robots: z.boolean().default(false).optional().describe("Skip robots.txt Disallow/Allow rules (respected by default)."),
      },
    },
    async ({ url, max_links, ignore_robots }) => {
      try {
        const { mapWebsite } = await import("./crawler.js");
        const result = await mapWebsite({ url, maxLinks: max_links, ignoreRobots: ignore_robots });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Map website failed: ${error.message || String(error)}` }],
        };
      }
    }
  );

  /**
   * Define the `crawl_website` tool
   */
  server.registerTool(
    "crawl_website",
    {
      description: `Recursively crawl an entire website or documentation section with depth limits, URL pattern filtering, and token accounting.`,
      inputSchema: {
        start_url: z.string().url().describe("Root URL to start the recursive crawl from."),
        max_depth: z.number().int().min(1).max(5).default(2).optional().describe("Maximum link traversal depth (default: 2)."),
        max_pages: z.number().int().min(1).max(20).default(5).optional().describe("Maximum total pages to crawl (default: 5, max: 20)."),
        include_patterns: z.array(z.string().max(200)).max(10).optional().describe("Substring patterns (`*` = wildcard) that candidate URLs must match (e.g. ['/docs/']). Max 10."),
        exclude_patterns: z.array(z.string().max(200)).max(10).optional().describe("Substring patterns (`*` = wildcard) for URLs to ignore (e.g. ['/login', '/tags/']). Max 10."),
        mode: z.enum(["fast", "deep"]).default("fast").describe("Crawl mode ('fast' native fetch or 'deep' Playwright browser)."),
        link_format: z.enum(["inline", "references", "strip"]).default("inline").optional().describe("Formatting of extracted hyperlinks."),
        image_mode: z.enum(["ignore", "alt_only", "markdown"]).default("ignore").optional().describe("Formatting of images."),
        ignore_robots: z.boolean().default(false).optional().describe("Skip robots.txt Disallow/Allow rules (respected by default)."),
      },
    },
    async ({ start_url, max_depth, max_pages, include_patterns, exclude_patterns, mode, link_format, image_mode, ignore_robots }) => {
      try {
        const { crawlWebsite } = await import("./crawler.js");
        const result = await crawlWebsite({
          startUrl: start_url,
          maxDepth: max_depth,
          maxPages: max_pages,
          includePatterns: include_patterns,
          excludePatterns: exclude_patterns,
          mode,
          linkFormat: link_format,
          imageMode: image_mode,
          ignoreRobots: ignore_robots,
        });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Crawl website failed: ${error.message || String(error)}` }],
        };
      }
    }
  );

  /**
   * Define the `extract_contacts` tool
   */
  server.registerTool(
    "extract_contacts",
    {
      description: `Extract verified contact information (emails, phone numbers, WhatsApp links, and social media profiles) from a website and its contact subpages. Drastically saves tokens compared to feeding the entire raw DOM to the LLM.`,
      inputSchema: {
        url: z.string().url().describe("Target website URL to extract contact details from."),
        deep_scan: z
          .boolean()
          .default(true)
          .optional()
          .describe("Whether to scan linked contact and about subpages (/contato, /about) for emails (default: true)."),
      },
    },
    async ({ url, deep_scan }) => {
      try {
        const { extractContacts } = await import("./contacts.js");
        const result = await extractContacts({ url, deepScan: deep_scan });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Contact extraction failed: ${error.message || String(error)}` }],
        };
      }
    }
  );

  /**
   * Define the `search_places` tool
   */
  server.registerTool(
    "search_places",
    {
      description: `Search for local businesses, places, and establishments on Google Maps, extracting structured entity data (title, address, phone, website, coordinates, rating).`,
      inputSchema: {
        query: z.string().describe("Search query (e.g. 'restaurantes em Pinheiros Sao Paulo', 'dentists in Bristol')."),
        limit: z.number().int().min(1).max(20).default(5).optional().describe("Maximum number of places to retrieve (default: 5, max: 20)."),
      },
    },
    async ({ query, limit }) => {
      try {
        const { searchPlaces } = await import("./places.js");
        const result = await searchPlaces({ query, limit });
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Search places failed: ${error.message || String(error)}` }],
        };
      }
    }
  );

  /**
   * Define the `discover_local_leads` tool (Google Maps Scraper engine)
   */
  server.registerTool(
    "discover_local_leads",
    {
      description: `Discover local businesses, establishments, and B2B prospects using the Google Maps engine.
Extracts title, category, formatted address, telephone, WhatsApp link, rating, review count, coordinates, and website URL.`,
      inputSchema: {
        query: z.string().describe("Target business niche or search term (e.g. 'dental clinic', 'vet clinic', 'coworking')"),
        location: z.string().optional().describe("City, neighborhood, or state (e.g. 'Bristol', 'Goiania')"),
        limit: z.number().int().min(1).max(100).default(20).optional().describe("Maximum number of places to retrieve (default: 20)"),
        lang: z.string().default("pt").optional().describe("Google Maps language code (default: 'pt')"),
      },
    },
    async ({ query, location, limit, lang }) => {
      try {
        const { discoverLocalLeads } = await import("./maps-bridge.js");
        const res = await discoverLocalLeads(query, { location, limit, lang });
        if (!res.success) {
          return {
            isError: true,
            content: [{ type: "text", text: `Google Maps discovery failed: ${res.error || "search failed"}` }],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { query: res.query, total: res.total, executionTimeMs: res.executionTimeMs, leads: res.data },
                null,
                2
              ),
            },
          ],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Google Maps discovery failed: ${error.message || String(error)}` }],
        };
      }
    }
  );

  /**
   * Define the `deep_enrich_lead` tool (LookaCrawler token-optimized enrichment)
   */
  server.registerTool(
    "deep_enrich_lead",
    {
      description: `Deeply enrich a business lead by crawling its official website with LookaCrawler's token-optimized engine.
Extracts verified emails, social media links (Instagram, LinkedIn), decision makers / founders, and generates a concise Markdown summary (<300 tokens) for LLMs.`,
      inputSchema: {
        title: z.string().describe("Company or establishment name"),
        website: z.string().url().describe("Company official website URL to crawl"),
        category: z.string().optional().describe("Company category or niche"),
        phone: z.string().optional().describe("Known phone number"),
        whatsapp: z.string().optional().describe("Known WhatsApp link"),
        mode: z.enum(["fast", "deep"]).default("fast").optional().describe("Crawl mode: 'fast' (HTTP) or 'deep' (stealth Playwright)"),
        link_format: z.enum(["inline", "references", "strip"]).default("references").optional().describe("Link formatting: references footnotes for token savings"),
        image_mode: z.enum(["markdown", "alt_only", "ignore"]).default("alt_only").optional().describe("Image mode: alt_only avoids CDN bloat"),
      },
    },
    async ({ title, website, category, phone, whatsapp, mode, link_format, image_mode }) => {
      try {
        const { deepEnrichLead } = await import("./enrichment-bridge.js");
        const result = await deepEnrichLead(
          {
            title,
            web_site: website,
            category,
            phone,
            whatsapp_link: whatsapp,
          },
          { mode, linkFormat: link_format, imageMode: image_mode }
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        };
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Deep enrichment failed: ${error.message || String(error)}` }],
        };
      }
    }
  );

  const jsonResult = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
  const failure = (what: string, error: any) => ({
    isError: true,
    content: [{ type: "text" as const, text: `${what} failed: ${error?.message || String(error)}` }],
  });

  server.registerTool(
    "lint_anti_slop",
    {
      description: `Lint copy for AI-slop patterns (throat-clearing openings, hollow buzzwords, "not just X, but Y" antitheses, emoji spam, no concrete numbers). Deterministic, offline, pt-BR and English.
Returns slopScore (0 = clean), the violations with a suggested fix each, and basic text metrics.`,
      inputSchema: {
        text: z.string().min(1).max(50_000).describe("Copy to lint."),
        language: z.enum(["pt", "en", "auto"]).default("auto").optional().describe("Rule set: 'pt', 'en' or 'auto' (both). Default: auto."),
      },
    },
    async ({ text, language }) => {
      try {
        const { lintAntiSlop } = await import("./anti-slop-linter.js");
        return jsonResult(lintAntiSlop(text, language));
      } catch (error: any) {
        return failure("Anti-slop lint", error);
      }
    }
  );

  server.registerTool(
    "find_company_leaders",
    {
      description: `Who runs a company, read from the official register instead of a web page: Companies House (UK, public register, no key) or the Receita Federal QSA (BR, BrasilAPI then MinhaReceita).
Returns the company record, the active officers / partners (name, display_name, role, appointed_on, source_url), how the record was tied to the input (match) and whether that tie is strong enough to address them by name (confirmed: number/CNPJ, or name plus registered postcode). name_only and site_only results are NOT confirmed. Every source attempt is listed with its error.`,
      inputSchema: {
        name: z.string().max(200).optional().describe("Company or trading name."),
        country: z.enum(["UK", "BR"]).optional().describe("UK or BR; inferred from the CNPJ, number or site TLD when omitted."),
        number: z.string().max(12).optional().describe("Companies House number (e.g. 01234567 or SC123456)."),
        cnpj: z.string().max(20).optional().describe("CNPJ, masked or not."),
        postcode: z.string().max(10).optional().describe("The business's UK postcode, to tell same-name companies apart."),
        site: z.string().max(500).optional().describe("The company's own website; read once for its company number, CNPJ, postcode and named people."),
      },
    },
    async (input) => {
      try {
        const { findCompanyLeaders } = await import("./company-leaders.js");
        return jsonResult(await findCompanyLeaders(input));
      } catch (error: any) {
        return failure("Company leaders", error);
      }
    }
  );

  server.registerTool(
    "lookup_social_profile",
    {
      description: `Read a public Instagram, LinkedIn or X/Twitter profile from its OpenGraph meta tags (no login, no API key): name, handle, bio, followers when exposed, and a one-line summary.
Login-walled pages return only a summary line. Other hosts return platform "unknown". For logged-in access use the CLI 'social' command.`,
      inputSchema: {
        url: z.string().url().describe("Profile URL (instagram.com, linkedin.com/company|in, x.com / twitter.com)."),
      },
    },
    async ({ url }) => {
      try {
        const { lookupSocialProfile } = await import("./social-public.js");
        return jsonResult(await lookupSocialProfile(url));
      } catch (error: any) {
        return failure("Social profile lookup", error);
      }
    }
  );

  server.registerTool(
    "search_social_intent",
    {
      description: `Search Reddit's public .json endpoint (no API key) for buying-intent posts and classify each as recommendation_request, problem_complaint, hiring_service or general_discussion.`,
      inputSchema: {
        query: z.string().min(1).max(300).describe("Search query, e.g. 'recommend a dentist Goiania'."),
        subreddit: z.string().regex(/^[A-Za-z0-9_]{2,21}$/).optional().describe("Restrict the search to one subreddit (name only)."),
        limit: z.number().int().min(1).max(25).default(5).optional().describe("Maximum posts (default: 5)."),
      },
    },
    async ({ query, subreddit, limit }) => {
      try {
        const { searchRedditIntent } = await import("./social-public.js");
        return jsonResult(await searchRedditIntent(query, { subreddit, limit }));
      } catch (error: any) {
        return failure("Social intent search", error);
      }
    }
  );

  server.registerTool(
    "tiktok_profile",
    {
      description: `Recent videos of a public TikTok profile (no login): id, url, author, description, createTime (ISO), views, likes, comments, shares, durationSec.
Tries yt-dlp first, then a plain browser reading the page's own data. Returns {ok:true, source, items} or {ok:false, status:"blocked"|"error", reason}; "blocked" (403/CAPTCHA) is final, do not retry.`,
      inputSchema: {
        handle: z.string().min(1).max(100).describe("Profile handle ('@name') or profile URL."),
        limit: z.number().int().min(1).max(100).default(20).optional().describe("Maximum videos (default: 20)."),
      },
    },
    async ({ handle, limit }) => {
      try {
        const { tiktokProfile } = await import("./tiktok.js");
        return jsonResult(await tiktokProfile(handle, { limit }));
      } catch (error: any) {
        return failure("TikTok profile", error);
      }
    }
  );

  server.registerTool(
    "watch_social",
    {
      description: `Read-only view of one social account: profile (name, bio, followers, following, posts) and recent posts (url, author, text, publishedAt, views, likes, comments, shares), same shape for TikTok, Instagram, Threads, Facebook and X.
TikTok is public (no login). Instagram, Threads, Facebook and X are read from the user's logged-in Chrome through the local bridge; nothing is clicked or posted. A value the page does not show is null. Returns {ok:false, status:"invalid_input"|"bridge_offline"|"not_logged_in"|"blocked"|"error", reason} on failure.`,
      inputSchema: {
        target: z.string().min(1).max(300).describe("Profile URL, or a handle ('@name') together with platform."),
        platform: z.enum(["tiktok", "instagram", "threads", "facebook", "x"]).optional().describe("Needed only when target is a handle."),
        limit: z.number().int().min(1).max(50).default(12).optional().describe("Maximum posts (default: 12)."),
      },
    },
    async ({ target, platform, limit }) => {
      try {
        const { watchSocial } = await import("./watch.js");
        return jsonResult(await watchSocial(target, { platform, limit }));
      } catch (error: any) {
        return failure("Watch social", error);
      }
    }
  );

  server.registerTool(
    "tiktok_trends",
    {
      description: `TikTok Creative Center trend list for a region (public page, no login): rank, kind, id, name, url, views, posts, author, createTime.
Without login Creative Center shows only the top few rows; 'video' is served for US only, 'song'/'creator' are not published. Same {ok, source, items} / {ok:false, status, reason} envelope as tiktok_profile.`,
      inputSchema: {
        region: z.string().regex(/^[A-Za-z]{2}$/).default("BR").optional().describe("Two-letter region code (default: BR)."),
        period: z.union([z.literal(7), z.literal(30)]).default(7).optional().describe("Days: 7 or 30 (default: 7)."),
        kind: z.enum(["hashtag", "song", "creator", "video"]).default("hashtag").optional().describe("List kind (default: hashtag)."),
      },
    },
    async ({ region, period, kind }) => {
      try {
        const { tiktokTrends } = await import("./tiktok.js");
        return jsonResult(await tiktokTrends({ region, period, kind }));
      } catch (error: any) {
        return failure("TikTok trends", error);
      }
    }
  );

  server.registerTool(
    "geo",
    {
      description: `AI search (GEO/AEO) toolkit. Pass file paths, never payloads.
action "analyze": ingest saved ChatGPT captures (files) for a brand config (config, JSON path), fetch the cited and retrieved pages, and report fan-out queries, brand status per prompt, domains, cited vs dropped page features, placement targets (third-party pages naming a competitor and not the brand) and AI crawler access. Markdown text by default; format "json" returns {ok:true, data, skipped, persistent}. With no files it reports from stored captures. Over SSE, config and files must sit under LOOKACRAWLER_GEO_DIR.
action "bots": robots.txt verdicts per AI crawler token (OpenAI, Anthropic, Perplexity, Google, Apple), llms.txt presence, and with js:true the share of text that needs JavaScript (opens a browser).
Failures: {ok:false, status:"unknown_shape", file, seenKeys} or {ok:false, status:"error", reason}.`,
      inputSchema: {
        action: z.enum(["analyze", "bots"]),
        files: z.array(z.string().min(1).max(1000)).max(200).optional().describe("analyze: capture files (paths)."),
        config: z.string().min(1).max(1000).optional().describe("analyze: brand config JSON path."),
        target: z.string().min(1).max(2000).optional().describe("bots: URL or domain."),
        format: z.enum(["md", "json"]).default("md").optional(),
        limit: z.number().int().min(1).max(500).optional().describe("analyze: rows per table (default: 15)."),
        maxAge: z.number().min(0).max(365).optional().describe("analyze: refetch pages older than this many days (default: 7)."),
        detail: z.boolean().optional().describe("analyze: include answer texts."),
        fetch: z.boolean().optional().describe("analyze: false reports from stored pages only (no network)."),
        js: z.boolean().optional().describe("bots: compare fast and rendered text."),
      },
    },
    async ({ action, files, config, target, format, limit, maxAge, detail, fetch, js }) => {
      try {
        if (action === "bots") {
          if (!target) return jsonResult({ ok: false, status: "error", reason: "bots needs target" });
          const { checkAiBots } = await import("./geo/bots.js");
          return jsonResult(await checkAiBots(target, { js }));
        }
        if (!config) return jsonResult({ ok: false, status: "error", reason: "analyze needs config" });
        // Over SSE a remote client names the paths: only files under LOOKACRAWLER_GEO_DIR.
        const { checkPaths } = await import("./geo/files.js");
        const access = transport === "sse" ? { mode: "confined" as const, root: process.env.LOOKACRAWLER_GEO_DIR } : { mode: "any" as const };
        let configPath: string;
        try {
          [configPath] = await checkPaths([config], access);
        } catch (error: any) {
          return jsonResult({ ok: false, status: "error", reason: error?.message || String(error) });
        }
        // A refused capture file is skipped like an unreadable one; the others still run.
        const filePaths: string[] = [];
        const refused: Array<{ file: string; status: "error"; detail: string }> = [];
        for (const file of files ?? []) {
          try {
            filePaths.push(...(await checkPaths([file], access)));
          } catch (error: any) {
            refused.push({ file, status: "error", detail: error?.message || String(error) });
          }
        }
        const { analyze } = await import("./geo/analyze.js");
        const result = await analyze({ files: filePaths, config: configPath, format, limit, maxAgeDays: maxAge, detail, fetch, skipped: refused });
        if (!result.ok) return jsonResult(result);
        if (result.format === "md") return { content: [{ type: "text" as const, text: result.report }] };
        return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, data: result.data, skipped: result.skipped, persistent: result.persistent }) }] };
      } catch (error: any) {
        return failure("GEO", error);
      }
    }
  );

  server.registerTool(
    "seo",
    {
      description: `Technical and on-page SEO toolkit. Inputs are URLs and numbers; nothing is stored.
action "audit": crawl one host from url (start redirects followed under each origin's robots.txt, sitemaps from robots.txt or /sitemap.xml) and report status codes, redirect chains, titles, meta descriptions, H1, canonicals, noindex and Googlebot blocks, hreflang pairs, internal links and orphan pages, sitemap coverage and schema.org types. maxPages default 100 (max 1000), maxDepth default 5.
action "vitals": Core Web Vitals for url from the PageSpeed Insights API, field data (URL and origin) apart from lab data. Uses LOOKACRAWLER_PAGESPEED_KEY when set.
Markdown text by default; format "json" returns {ok:true, data}. Failures: {ok:false, status:"robots"|"robots_unreachable"|<failure status>, reason}.`,
      inputSchema: {
        action: z.enum(["audit", "vitals"]),
        url: z.string().url().max(2000).describe("Start URL (audit) or page URL (vitals)."),
        maxPages: z.number().int().min(1).max(1000).optional().describe("audit: page budget (default: 100)."),
        maxDepth: z.number().int().min(0).max(20).optional().describe("audit: link depth (default: 5)."),
        include: z.array(z.string().min(1).max(200)).max(20).optional().describe("audit: crawl only URLs containing one of these (* is a wildcard)."),
        exclude: z.array(z.string().min(1).max(200)).max(20).optional().describe("audit: skip URLs containing one of these."),
        ignoreRobots: z.boolean().optional().describe("audit: skip robots.txt rules on the start host and its www twin (other hosts are still asked); only for a site you own."),
        strategy: z.enum(["mobile", "desktop"]).default("mobile").optional().describe("vitals: device (default: mobile)."),
        format: z.enum(["md", "json"]).default("md").optional(),
        limit: z.number().int().min(1).max(500).optional().describe("audit: rows per table (default: 15)."),
      },
    },
    async ({ action, url, maxPages, maxDepth, include, exclude, ignoreRobots, strategy, format, limit }) => {
      try {
        if (action === "vitals") {
          const { runVitals, renderVitalsMarkdown } = await import("./seo/vitals.js");
          const result = await runVitals({ url, strategy });
          if (!result.ok || format === "json") return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
          return { content: [{ type: "text" as const, text: renderVitalsMarkdown(result.data) }] };
        }
        const { runSeoAudit } = await import("./seo/audit.js");
        const { renderAuditMarkdown } = await import("./seo/report.js");
        const result = await runSeoAudit({ url, maxPages, maxDepth, include, exclude, ignoreRobots, limit });
        if (!result.ok || format === "json") return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
        return { content: [{ type: "text" as const, text: renderAuditMarkdown(result.data) }] };
      } catch (error: any) {
        return failure("SEO", error);
      }
    }
  );

  server.registerTool(
    "audit_company_website",
    {
      description: `Audit one page of a company website (for a whole-site SEO crawl use the seo tool): SEO checklist score with the issues found, conversion channels (WhatsApp, phone, email, online booking, contact form), listed services, value proposition and a 0-100 digital-maturity score. Deterministic, no paid API.`,
      inputSchema: {
        url: z.string().url().describe("Website to audit."),
        company_name: z.string().max(200).optional().describe("Company name (default: taken from the page title)."),
        mode: z.enum(["fast", "deep"]).default("fast").optional().describe("'fast' (HTTP) or 'deep' (headless browser)."),
      },
    },
    async ({ url, company_name, mode }) => {
      try {
        await validateTargetUrl(url);
        const { auditCompanyWebsite } = await import("./competitor-intelligence.js");
        return jsonResult(await auditCompanyWebsite(url, { companyName: company_name, mode }));
      } catch (error: any) {
        return failure("Website audit", error);
      }
    }
  );

  const growthInput = {
    url: z.string().url().describe("The client's own website."),
    niche: z.string().min(1).max(200).describe("Business niche, e.g. 'dental clinic'."),
    location: z.string().min(1).max(200).describe("City or region for the competitor search."),
    company_name: z.string().max(200).optional().describe("Company name override."),
    max_competitors: z.number().int().min(1).max(10).default(3).optional().describe("Competitors to review (default: 3)."),
    locale: z.enum(["pt", "en"]).default("pt").optional().describe("Language of the generated text (default: pt)."),
  };
  type GrowthArgs = { url: string; niche: string; location: string; company_name?: string; max_competitors?: number; locale?: "pt" | "en" };
  const runGrowth = async (a: GrowthArgs) => {
    await validateTargetUrl(a.url);
    const { runGrowthEngine } = await import("./growth-planner.js");
    return runGrowthEngine({
      websiteUrl: a.url,
      companyName: a.company_name,
      niche: a.niche,
      location: a.location,
      maxCompetitors: a.max_competitors,
      locale: a.locale,
    });
  };

  server.registerTool(
    "analyze_competitors",
    {
      description: `Audit the client's site, find local competitors on Google Maps and review each one's site (reputation, online booking, WhatsApp, keywords). Returns the audit, the competitor profiles and the market gaps. Needs the maps-leads scraper.`,
      inputSchema: growthInput,
    },
    async (a) => {
      try {
        const { audit, analysis } = await runGrowth(a);
        return jsonResult({ audit, analysis });
      } catch (error: any) {
        return failure("Competitor analysis", error);
      }
    }
  );

  server.registerTool(
    "generate_growth_plan",
    {
      description: `Build a deterministic growth plan from the site audit and competitor review: SEO keywords and meta tags, a one-week content plan and an outreach playbook, each piece linted for AI-slop. Proof lines cite only observed data; unknown facts are left as [bracketed] slots. Needs the maps-leads scraper.`,
      inputSchema: growthInput,
    },
    async (a) => {
      try {
        return jsonResult((await runGrowth(a)).plan);
      } catch (error: any) {
        return failure("Growth plan", error);
      }
    }
  );

  server.registerTool(
    "gtm_pipeline_run",
    {
      description: `Run the GTM pipeline: Google Maps discovery for a niche/location, website enrichment (emails, socials, decision makers) and an outreach copy draft per lead, linted for AI-slop. Draft only: nothing is sent or written to disk. Needs the maps-leads scraper.`,
      inputSchema: {
        niche: z.string().min(1).max(200).describe("Business niche to search, e.g. 'dental clinic'."),
        location: z.string().max(200).optional().describe("City or region."),
        limit: z.number().int().min(1).max(20).default(5).optional().describe("Leads to process (default: 5)."),
        offer: z.string().max(200).optional().describe("What you offer, in one short phrase, used verbatim in the draft."),
        locale: z.enum(["pt", "en", "auto"]).default("auto").optional().describe("Draft language; 'auto' follows the lead's country."),
        mode: z.enum(["fast", "deep"]).default("fast").optional().describe("Enrichment crawl mode."),
      },
    },
    async ({ niche, location, limit, offer, locale, mode }) => {
      try {
        const { runGtmPipeline } = await import("./gtm-pipeline.js");
        return jsonResult(await runGtmPipeline({ niche, location, limit, offer, locale, mode }));
      } catch (error: any) {
        return failure("GTM pipeline", error);
      }
    }
  );

  /**
   * Register MCP Resources
   */
  server.registerResource(
    "crawler_metrics",
    "crawler://metrics",
    {
      title: "LookaCrawler Performance Metrics",
      description: "Live performance, byte count, request status, and cache statistics",
      mimeType: "application/json",
    },
    async () => ({
      contents: [
        {
          uri: "crawler://metrics",
          mimeType: "application/json",
          text: JSON.stringify(getMetrics(), null, 2),
        },
      ],
    })
  );

  server.registerResource(
    "cache_stats",
    "crawler://cache/stats",
    {
      title: "LookaCrawler Cache Statistics",
      description: "Statistics of cached pages in the local SQLite WAL database",
      mimeType: "application/json",
    },
    async () => {
      let totalCached = 0;
      try {
        const row = db?.query<{ count: number }, []>("SELECT COUNT(*) as count FROM pages").get();
        totalCached = row?.count || 0;
      } catch {
        /* ignore */
      }
      return {
        contents: [
          {
            uri: "crawler://cache/stats",
            mimeType: "application/json",
            text: JSON.stringify(
              {
                totalCachedPages: totalCached,
                ttlHours: 24,
                journalMode: "WAL",
              },
              null,
              2
            ),
          },
        ],
      };
    }
  );

  /**
   * Register MCP Prompts
   */
  server.registerPrompt(
    "crawl-and-summarize",
    {
      title: "Crawl & Summarize Website",
      description: "Extract clean Markdown from a target URL and generate a high-density executive summary",
      argsSchema: {
        url: z.string().url().describe("Target website URL to extract and summarize"),
      },
    },
    async ({ url }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please use the extract_web_content tool to crawl "${url}". Once extracted, produce a comprehensive executive summary in bullet points, highlighting key takeaways, architectural decisions, and important data points.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    "compare-pages",
    {
      title: "Compare Two Web Pages",
      description: "Crawl two URLs concurrently and produce a comparative matrix",
      argsSchema: {
        url_a: z.string().url().describe("First URL"),
        url_b: z.string().url().describe("Second URL"),
      },
    },
    async ({ url_a, url_b }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please use the batch_extract_web_content tool to extract "${url_a}" and "${url_b}". Then, create a detailed side-by-side comparison table comparing features, pricing, architecture, and value proposition.`,
          },
        },
      ],
    })
  );

  return server;
}

/**
 * Start input/output transport for MCP client communication (stdio or SSE HTTP)
 */
async function main() {
  const args = process.argv.slice(2);
  let transportMode = "stdio";
  let port = 3000;
  let host = process.env.HOST || "127.0.0.1";

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--transport=sse" || args[i] === "--sse") {
      transportMode = "sse";
    } else if (args[i] === "--transport" && args[i + 1]) {
      transportMode = args[i + 1];
      i++;
    } else if (args[i].startsWith("--transport=")) {
      transportMode = args[i].split("=")[1];
    } else if (args[i] === "--port" && args[i + 1]) {
      port = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i].startsWith("--port=")) {
      port = parseInt(args[i].split("=")[1], 10);
    } else if (args[i] === "--host" && args[i + 1]) {
      host = args[i + 1];
      i++;
    } else if (args[i].startsWith("--host=")) {
      host = args[i].split("=")[1];
    }
  }

  if (transportMode === "sse") {
    const security = resolveSseSecurity(host, port);
    if (security.generatedToken) {
      console.error(
        `[lookacrawler] SSE is bound to ${host} and LOOKACRAWLER_SSE_TOKEN is not set.\n` +
          `[lookacrawler] Generated a token for this run; clients must send "Authorization: Bearer ${security.token}".\n` +
          `[lookacrawler] Set LOOKACRAWLER_SSE_TOKEN to keep a stable token across restarts.`
      );
    } else if (!security.token && !security.loopback) {
      console.error(
        `[lookacrawler] WARNING: SSE server on ${host} WITHOUT authentication (LOOKACRAWLER_SSE_ALLOW_UNAUTHENTICATED=true).`
      );
    }

    // Every SSE client gets its own McpServer + transport, keyed by the
    // transport's sessionId. Sessions are capped so an authorised client
    // cannot exhaust memory by opening streams in a loop.
    const maxSessions = Math.max(1, Number(process.env.LOOKACRAWLER_SSE_MAX_SESSIONS || 16));
    const sessions = new Map<string, { transport: SSEServerTransport; server: McpServer }>();
    const releaseSession = async (sessionId: string) => {
      const session = sessions.get(sessionId);
      if (!session) return;
      sessions.delete(sessionId);
      await session.server.close().catch(() => {});
    };

    const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      for (const [name, value] of Object.entries(corsHeaders(req, security))) {
        res.setHeader(name, value);
      }

      const verdict = checkSseRequest(req, security);
      if (!verdict.ok) {
        res.writeHead(verdict.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: verdict.error }));
        return;
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // "GET //" and the like: a request line can hold what URL refuses to parse.
      const url = URL.parse(req.url || "/", "http://localhost");
      if (!url) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid request URL" }));
        return;
      }
      if (url.pathname === "/health" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", metrics: getMetrics() }));
      } else if (url.pathname === "/metrics" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(getMetrics()));
      } else if (url.pathname === "/sse" && req.method === "GET") {
        if (sessions.size >= maxSessions) {
          res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "5" });
          res.end(JSON.stringify({ error: `Too many SSE sessions (max ${maxSessions})` }));
          return;
        }
        const transport = new SSEServerTransport("/messages", res);
        const sessionServer = buildMcpServer("sse");
        const sessionId = transport.sessionId;
        sessions.set(sessionId, { transport, server: sessionServer });
        // Bun's node:http never emits "close" on the response when the client
        // disconnects — only on the request — so listen on both.
        req.on("close", () => void releaseSession(sessionId));
        res.on("close", () => void releaseSession(sessionId));
        try {
          await sessionServer.connect(transport);
        } catch (error) {
          await releaseSession(sessionId);
          if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Failed to start SSE session" }));
          console.error("[lookacrawler] SSE session failed:", error);
        }
      } else if (url.pathname === "/messages" && req.method === "POST") {
        const session = sessions.get(url.searchParams.get("sessionId") || "");
        if (session) {
          await session.transport.handlePostMessage(req, res);
        } else {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "SSE session not established" }));
        }
      } else if (url.pathname.startsWith("/v2/")) {
        // Firecrawl v2-compatible REST routes, behind the same auth as above.
        const { handleV2 } = await import("./v2-api.js");
        await handleV2(req, res, url.pathname);
      } else {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
      }
    };

    // One bad request must not end the process: an async handler that rejects
    // here would be an unhandled rejection.
    const httpServer = createServer((req, res) => {
      handleRequest(req, res).catch((error) => {
        console.error("[lookacrawler] Request failed:", error);
        if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
        if (!res.writableEnded) res.end(JSON.stringify({ error: "Internal server error" }));
      });
    });

    httpServer.on("error", (error: NodeJS.ErrnoException) => {
      console.error(
        error.code === "EADDRINUSE"
          ? `[lookacrawler] Port ${port} is already in use on ${host}. Stop the other process or pass --port <n>.`
          : `[lookacrawler] SSE server failed: ${error.message}`
      );
      process.exit(1);
    });

    httpServer.listen(port, host, () => {
      console.log(`LookaCrawler MCP Server listening on SSE transport at http://${host}:${port}/sse`);
    });
  } else {
    const transport = new StdioServerTransport();
    await buildMcpServer().connect(transport);
    console.error("LookaCrawler MCP Server running on stdio transport");
  }
}

main().catch((error) => {
  console.error("Fatal error starting LookaCrawler MCP server:", error);
  process.exit(1);
});

const shutdown = () =>
  void import("./lifecycle.js")
    .then(({ runCleanups }) => runCleanups(5_000))
    .finally(() => process.exit(0));
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
