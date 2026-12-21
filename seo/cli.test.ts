import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { serveSite } from "../fixtures/seo/site";
import { runCli } from "../test-spawn";

// Children get the test DB (":memory:" from test-setup) and never inherit LOOKACRAWLER_ALLOW_LOCAL.
const { LOOKACRAWLER_ALLOW_LOCAL: _allowLocal, LOOKACRAWLER_PAGESPEED_KEY: _key, ...childEnv } = process.env;
const cli = (args: string[], env: Record<string, string | undefined> = childEnv) => runCli(args, { env });
const root = join(import.meta.dir, "..");

describe("CLI: seo", () => {
  let site: ReturnType<typeof serveSite>;
  beforeAll(() => {
    site = serveSite();
  });
  afterAll(() => {
    site.server.stop(true);
  });

  test("audit prints the Markdown report for the fixture site", async () => {
    const r = await cli(["seo", "audit", site.start, "--limit", "3"], { ...childEnv, LOOKACRAWLER_ALLOW_LOCAL: "true" });
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("# SEO audit: localhost\n")).toBe(true);
    expect(r.stdout).toContain("| /old | 301 → 301 | /new | 200 | 1 |");
    expect(r.stdout).toContain("more rows (raise --limit).");
  }, 60_000);

  test("audit --format json prints one minified envelope", async () => {
    const r = await cli(["seo", "audit", site.start, "--format", "json", "--max-pages", "3"], { ...childEnv, LOOKACRAWLER_ALLOW_LOCAL: "true" });
    expect(r.code).toBe(0);
    expect(r.stdout.trim().split("\n")).toHaveLength(1);
    const out = JSON.parse(r.stdout);
    expect(out.ok).toBe(true);
    expect(out.data.scope).toMatchObject({ maxPages: 3, budgetHit: true });
  }, 60_000);

  test("failures print the envelope and exit 1", async () => {
    const local = await cli(["seo", "audit", "http://127.0.0.1:9/"]);
    expect(local.code).toBe(1);
    expect(JSON.parse(local.stdout)).toMatchObject({ ok: false, status: "blocked_private" });
    const usage = await cli(["seo"]);
    expect(usage.code).toBe(1);
    expect(JSON.parse(usage.stdout)).toMatchObject({ ok: false, status: "invalid_input" });
    const strategy = await cli(["seo", "vitals", "https://example.com/", "--strategy", "tablet"]);
    expect(strategy.code).toBe(1);
    expect(JSON.parse(strategy.stdout)).toMatchObject({ ok: false, status: "invalid_input" });
    const pattern = await cli(["seo", "audit", "https://example.com/", "--exclude", "a|b"]);
    expect(pattern.code).toBe(1);
    expect(JSON.parse(pattern.stdout)).toMatchObject({ ok: false, status: "invalid_input" });
  }, 60_000);

  test("--help documents seo and points audit to it", async () => {
    const { stdout } = await cli(["--help"]);
    expect(stdout).toContain("seo audit <url>");
    expect(stdout).toContain("seo vitals <url>");
    expect(stdout).toContain("LOOKACRAWLER_PAGESPEED_KEY");
    expect(stdout).toContain("Whole site: seo audit.");
  }, 15_000);
});

describe("MCP: seo tool", () => {
  let client: Client;
  beforeAll(async () => {
    client = new Client({ name: "seo-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({ command: "bun", args: ["index.ts"], cwd: root, env: childEnv as Record<string, string>, stderr: "ignore" })
    );
  }, 20_000);
  afterAll(async () => {
    await client?.close();
  });

  test("is registered and refuses a private host with the envelope", async () => {
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("seo");
    const audit: any = await client.callTool({ name: "seo", arguments: { action: "audit", url: "http://127.0.0.1:9/" } });
    expect(JSON.parse(audit.content[0].text)).toMatchObject({ ok: false, status: "blocked_private" });
    const vitals: any = await client.callTool({ name: "seo", arguments: { action: "vitals", url: "http://127.0.0.1:9/" } });
    expect(JSON.parse(vitals.content[0].text)).toMatchObject({ ok: false, status: "blocked_private" });
  });
});
