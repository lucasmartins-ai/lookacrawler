/**
 * AI crawler tokens, read from each vendor's own page on AI_BOTS_CHECKED.
 * Update the date and the source when a vendor changes its list.
 */

export type BotRole = "search" | "user" | "training";

export interface AiBot {
  token: string;
  vendor: string;
  role: BotRole;
  source: string;
}

export const AI_BOTS_CHECKED = "2026-12-21";

const OPENAI = "https://platform.openai.com/docs/bots";
const ANTHROPIC = "https://support.claude.com/en/articles/8896518-does-anthropic-crawl-data-from-the-web-and-how-can-site-owners-block-the-crawler";
const PERPLEXITY = "https://docs.perplexity.ai/guides/bots";
const GOOGLE = "https://developers.google.com/search/docs/crawling-indexing/google-common-crawlers";
const APPLE = "https://support.apple.com/en-us/119829";

export const AI_BOTS: readonly AiBot[] = [
  { token: "OAI-SearchBot", vendor: "OpenAI", role: "search", source: OPENAI },
  { token: "ChatGPT-User", vendor: "OpenAI", role: "user", source: OPENAI },
  { token: "GPTBot", vendor: "OpenAI", role: "training", source: OPENAI },
  { token: "Claude-SearchBot", vendor: "Anthropic", role: "search", source: ANTHROPIC },
  { token: "Claude-User", vendor: "Anthropic", role: "user", source: ANTHROPIC },
  { token: "ClaudeBot", vendor: "Anthropic", role: "training", source: ANTHROPIC },
  { token: "PerplexityBot", vendor: "Perplexity", role: "search", source: PERPLEXITY },
  { token: "Perplexity-User", vendor: "Perplexity", role: "user", source: PERPLEXITY },
  { token: "Google-Extended", vendor: "Google", role: "training", source: GOOGLE },
  { token: "Applebot", vendor: "Apple", role: "search", source: APPLE },
  { token: "Applebot-Extended", vendor: "Apple", role: "training", source: APPLE },
];
