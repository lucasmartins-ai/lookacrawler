import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_OPTIONS, findOptionError, getNumber, getOption, getPositionalArgs } from "./cli-options.js";
import { runCli } from "./test-spawn";

describe("findOptionError", () => {
  test.each([
    [["antislop", "x", "--regiao", "goiania"], "unknown option --regiao for 'antislop'"],
    [["init", "--dryrun"], "unknown option --dryrun for 'init'"],
    [["seo", "audit", "https://a.example", "--json"], "Options: --no-escalate, --format"],
    [["enrich-batch", "leads.json", "--concurrency", "abc"], '--concurrency must be a whole number, 1 or more; got "abc"'],
    [["crawl", "https://a.example", "--concurrency", "0"], "--concurrency must be"],
    [["crawl", "https://a.example", "--max-pages", "10x"], "--max-pages must be"],
    [["maps", "x", "--limit", "-5"], '--limit must be a whole number, 1 or more; got "-5"'],
    [["maps", "x", "--limit", "1.5"], "--limit must be"],
    [["maps", "x", "--limit="], "--limit needs a value"],
    [["maps", "x", "--limit"], "--limit needs a value"],
    [["maps", "x", "--limit", "--email"], "--limit needs a value"],
    [["daemon", "status", "--port", "70000"], "between 1 and 65535"],
    [["extract", "https://a.example", "--mode", "depe"], '--mode must be one of fast, deep; got "depe"'],
    [["contacts", "https://a.example", "--no-deep=1"], "--no-deep takes no value"],
    [["gtm", "--niche", "x", "--output", "a.csv"], "unknown option --output for 'gtm'"],
    [["maps", "x", "--constructor"], "unknown option --constructor"],
  ])("%j", (args, message) => {
    expect(findOptionError(args)).toContain(message);
  });

  test.each([
    [["extract", "https://a.example", "--max-retries", "0", "--no-escalate", "-o", "out.md"]],
    [["crawl", "https://a.example", "--max-depth=0", "--mode=deep"]],
    [["geo", "analyze", "a.json", "--max-age", "0.5"]],
    [["gtm", "--niche", "x", "--offer=- desconto"]],
    [["antislop", "- item de lista"]],
    [["contacts", "https://a.example", "--json"]],
    [["serve", "--transport", "sse", "--anything"]], // read by the server itself
    [["not-a-command", "--x"]], // reported as an unknown command
  ])("accepts %j", (args) => {
    expect(findOptionError(args)).toBeNull();
  });
});

test("options, their values and positional text are told apart", () => {
  const args = ["social", "ig-comment", "https://a.example/p", "- ótimo", "--reply-to", "42", "--limit=3", "--live"];
  expect(getPositionalArgs(args)).toEqual(["ig-comment", "https://a.example/p", "- ótimo"]);
  expect(getOption(args, "--reply-to")).toBe("42");
  expect(getNumber(args, "--limit")).toBe(3);
  expect(getNumber(args, "--missing")).toBeUndefined();
});

test("--help and the option table describe the same options", async () => {
  const { stdout: help } = await runCli(["--help"]);
  // "Options for 'map' / 'crawl':" and the lines under it, up to a blank line.
  for (const [, title, body] of help.matchAll(/^(?:Options|Subcommands) for (.+):\n((?: .*\n)+)/gm)) {
    const commands = [...title.matchAll(/'([a-z-]+)/g)].map((m) => m[1]).filter((c) => c !== "serve");
    if (commands.length === 0) continue;
    for (const [, line] of body.matchAll(/^ {2}(-.*?)(?: {2,}|$)/gm)) {
      for (const [flag] of line.matchAll(/(?<=^|, )--?[a-z-]+/g)) {
        expect([title, flag, commands.some((c) => flag in COMMAND_OPTIONS[c])]).toEqual([title, flag, true]);
      }
    }
  }
  for (const [command, options] of Object.entries(COMMAND_OPTIONS)) {
    for (const flag of Object.keys(options)) {
      expect([command, flag, new RegExp(`${flag}(?![a-z-])`).test(help)]).toEqual([command, flag, true]);
    }
  }
}, 20_000);

describe("the CLI refuses before doing any work", () => {
  test("a bad number does not write the output file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-cli-options-"));
    writeFileSync(join(dir, "leads.json"), JSON.stringify([{ title: "A", website: "https://a.example" }]));
    const r = await runCli(["enrich-batch", join(dir, "leads.json"), "--concurrency", "abc", "-o", join(dir, "out.json")]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--concurrency must be a whole number, 1 or more; got "abc"');
    expect(readdirSync(dir)).toEqual(["leads.json"]);
  }, 20_000);

  test("commands that answer in JSON report it in JSON", async () => {
    const r = await runCli(["seo", "audit", "https://a.example", "--max-pages", "many"]);
    expect(r.code).toBe(1);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, status: "invalid_input" });
  }, 20_000);
});
