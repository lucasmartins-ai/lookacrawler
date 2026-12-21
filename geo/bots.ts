/**
 * May AI crawlers read a site? robots.txt verdicts per AI agent token,
 * /llms.txt presence, and (opt-in) how much text needs JavaScript.
 */

import { extractDeep, extractFast, fetchHtml } from "../extractor.js";
import { fetchRobotsTxt, isPathAllowed, normalizeRobotsPath, parseRobots, type RobotsGroup } from "../robots.js";
import { validateTargetUrl } from "../security.js";
import { AI_BOTS, AI_BOTS_CHECKED, type BotRole } from "./bots-data.js";

export type RobotsFileState = "applied" | "none" | "unreachable";

export interface BotVerdict {
  token: string;
  vendor: string;
  role: BotRole;
  /** Which robots.txt group decided: one naming the token, `*`, or none. */
  group: RobotsGroup;
  rootAllowed: boolean;
  pathAllowed: boolean;
}

export interface JsCheck {
  fastWords: number;
  deepWords: number;
  /** Share of the rendered words (as a multiset) missing without JavaScript, 0 to 1. */
  jsOnlyShare: number;
}

export interface BotsReport {
  ok: true;
  origin: string;
  path: string;
  robots: RobotsFileState;
  llmsTxt: boolean | null;
  checked: string;
  bots: BotVerdict[];
  js?: JsCheck | { error: string };
}

export type BotsResult = BotsReport | { ok: false; status: "error"; reason: string };

export interface BotsDeps {
  robotsTxt: (origin: string) => Promise<{ state: "fetched" | "none" | "unreachable"; txt: string }>;
  llmsTxt: (origin: string) => Promise<boolean | null>;
  fastMarkdown: (url: string) => Promise<string>;
  deepMarkdown: (url: string) => Promise<string>;
}

const defaultDeps: BotsDeps = {
  robotsTxt: (origin) => fetchRobotsTxt(origin),
  llmsTxt: async (origin) => {
    try {
      const body = await fetchHtml(`${origin}/llms.txt`, { timeoutMs: 5000, scanChallenge: false });
      // A SPA answers every path with its HTML shell; that is not an llms.txt.
      return !/^\s*</.test(body) && body.trim().length > 0;
    } catch (err) {
      return /HTTP 4\d\d/.test(err instanceof Error ? err.message : String(err)) ? false : null;
    }
  },
  fastMarkdown: (url) => extractFast({ url }),
  deepMarkdown: (url) => extractDeep({ url }),
};

/** Pure: verdicts for every known AI agent. "unreachable" robots.txt means complete disallow (RFC 9309). */
export function botVerdicts(state: RobotsFileState, txt: string, path: string): BotVerdict[] {
  const target = normalizeRobotsPath(path || "/");
  return AI_BOTS.map((bot) => {
    if (state !== "applied") {
      const allowed = state === "none";
      return { token: bot.token, vendor: bot.vendor, role: bot.role, group: "none" as const, rootAllowed: allowed, pathAllowed: allowed };
    }
    const { rules, group } = parseRobots(txt, bot.token);
    return {
      token: bot.token,
      vendor: bot.vendor,
      role: bot.role,
      group,
      rootAllowed: isPathAllowed(rules, "/"),
      pathAllowed: isPathAllowed(rules, target),
    };
  });
}

const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

export function countWords(text: string): number {
  return text.match(WORD)?.length ?? 0;
}

/**
 * Share of rendered words the fast fetch never saw, counted as a multiset: a
 * page that swaps placeholder text for its content scores high even when the
 * word counts match.
 */
export function jsCheck(fast: string, deep: string): JsCheck {
  const seen = new Map<string, number>();
  const fastWords = fast.match(WORD) ?? [];
  for (const w of fastWords) seen.set(w.toLowerCase(), (seen.get(w.toLowerCase()) ?? 0) + 1);
  const deepWords = deep.match(WORD) ?? [];
  let missing = 0;
  for (const w of deepWords) {
    const key = w.toLowerCase();
    const left = seen.get(key) ?? 0;
    if (left > 0) seen.set(key, left - 1);
    else missing++;
  }
  const share = deepWords.length === 0 ? 0 : missing / deepWords.length;
  return { fastWords: fastWords.length, deepWords: deepWords.length, jsOnlyShare: Math.round(share * 100) / 100 };
}

/** Accepts a URL or a bare domain ("example.com" means https://example.com/). */
export function parseTarget(target: string): URL {
  const trimmed = target.trim();
  return new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
}

export async function checkAiBots(target: string, options: { js?: boolean } = {}, deps: BotsDeps = defaultDeps): Promise<BotsResult> {
  let url: URL;
  try {
    url = parseTarget(target);
    await validateTargetUrl(url.href);
  } catch (err) {
    return { ok: false, status: "error", reason: err instanceof Error ? err.message : String(err) };
  }
  const origin = url.origin;
  const path = `${url.pathname}${url.search}`;
  const [robots, llmsTxt] = await Promise.all([deps.robotsTxt(origin), deps.llmsTxt(origin)]);
  // A 200 that serves HTML (SPA shell, challenge page) holds no rules.
  const state: RobotsFileState =
    robots.state === "fetched" ? (/^\s*</.test(robots.txt) ? "none" : "applied") : robots.state;
  const report: BotsReport = {
    ok: true,
    origin,
    path,
    robots: state,
    llmsTxt,
    checked: AI_BOTS_CHECKED,
    bots: botVerdicts(state, robots.txt, path),
  };
  if (options.js) {
    try {
      const [fast, deep] = await Promise.all([deps.fastMarkdown(url.href), deps.deepMarkdown(url.href)]);
      report.js = jsCheck(fast, deep);
    } catch (err) {
      report.js = { error: err instanceof Error ? err.message : String(err) };
    }
  }
  return report;
}
