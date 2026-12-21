import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { botVerdicts, checkAiBots, countWords, jsCheck, parseTarget, type BotsDeps } from "./bots";
import { AI_BOTS } from "./bots-data";

const robots = (name: string) => readFileSync(join(import.meta.dir, "../fixtures/geo/robots", `${name}.txt`), "utf8");
const byToken = (verdicts: ReturnType<typeof botVerdicts>) => Object.fromEntries(verdicts.map((v) => [v.token, v]));

const deps = (over: Partial<BotsDeps> = {}): BotsDeps => ({
  robotsTxt: async () => ({ state: "fetched", txt: robots("blocks-training") }),
  llmsTxt: async () => true,
  fastMarkdown: async () => "one two",
  deepMarkdown: async () => "one two three four",
  ...over,
});

describe("botVerdicts", () => {
  test("training blocked by name, search allowed through the wildcard group", () => {
    const v = byToken(botVerdicts("applied", robots("blocks-training"), "/admin/x"));
    expect(v.GPTBot).toMatchObject({ group: "specific", rootAllowed: false, pathAllowed: false });
    expect(v.ClaudeBot.rootAllowed).toBe(false);
    expect(v["Google-Extended"].rootAllowed).toBe(false);
    expect(v["OAI-SearchBot"]).toMatchObject({ group: "wildcard", rootAllowed: true, pathAllowed: false });
    expect(v["Claude-User"].rootAllowed).toBe(true);
  });

  test("a named group overrides a wildcard block", () => {
    const v = byToken(botVerdicts("applied", robots("wildcard-block"), "/private/a"));
    expect(v["OAI-SearchBot"]).toMatchObject({ group: "specific", rootAllowed: true, pathAllowed: false });
    expect(v.PerplexityBot).toMatchObject({ group: "wildcard", rootAllowed: false });
  });

  test("no robots.txt allows all; unreachable disallows all", () => {
    expect(botVerdicts("none", "", "/").every((v) => v.rootAllowed && v.group === "none")).toBe(true);
    expect(botVerdicts("unreachable", "", "/").every((v) => !v.rootAllowed && !v.pathAllowed)).toBe(true);
    expect(botVerdicts("none", "", "/")).toHaveLength(AI_BOTS.length);
  });
});

describe("checkAiBots", () => {
  test("reports per token, llms.txt and the checked date", async () => {
    const r = await checkAiBots("acme.example", {}, deps());
    if (!r.ok) throw new Error(r.reason);
    expect(r.origin).toBe("https://acme.example");
    expect(r.path).toBe("/");
    expect(r.robots).toBe("applied");
    expect(r.llmsTxt).toBe(true);
    expect(r.js).toBeUndefined();
  });

  test("an HTML robots.txt holds no rules", async () => {
    const r = await checkAiBots("https://acme.example/", {}, deps({ robotsTxt: async () => ({ state: "fetched", txt: "<!doctype html><p>app</p>" }) }));
    if (!r.ok) throw new Error(r.reason);
    expect(r.robots).toBe("none");
    expect(r.bots.every((b) => b.rootAllowed)).toBe(true);
  });

  test("--js compares fast and rendered word counts", async () => {
    const r = await checkAiBots("https://acme.example/", { js: true }, deps());
    if (!r.ok) throw new Error(r.reason);
    expect(r.js).toEqual({ fastWords: 2, deepWords: 4, jsOnlyShare: 0.5 });
    const failed = await checkAiBots("https://acme.example/", { js: true }, deps({ deepMarkdown: async () => Promise.reject(new Error("no browser")) }));
    if (!failed.ok) throw new Error(failed.reason);
    expect(failed.js).toEqual({ error: "no browser" });
  });

  test("private hosts and junk are refused before any request", async () => {
    let called = false;
    const spy = deps({ robotsTxt: async () => ((called = true), { state: "none", txt: "" }) });
    expect(await checkAiBots("http://127.0.0.1:9/", {}, spy)).toMatchObject({ ok: false, status: "error" });
    expect(await checkAiBots("https://intranet.private-test/", {}, spy)).toMatchObject({ ok: false, status: "error" });
    expect(await checkAiBots("http://exa mple", {}, spy)).toMatchObject({ ok: false, status: "error" });
    expect(called).toBe(false);
  });
});

test("jsCheck counts content, not length: a placeholder swap is all JavaScript", () => {
  expect(jsCheck("loading please wait now", "Acme builds client portals")).toEqual({ fastWords: 4, deepWords: 4, jsOnlyShare: 1 });
  expect(jsCheck("Acme builds client portals", "Acme builds client portals")).toMatchObject({ jsOnlyShare: 0 });
  expect(jsCheck("", "")).toMatchObject({ jsOnlyShare: 0 });
});

test("helpers", () => {
  expect(parseTarget("example.com/a?b=1").href).toBe("https://example.com/a?b=1");
  expect(countWords("Don’t stop — co-op 3 times")).toBe(5);
});
