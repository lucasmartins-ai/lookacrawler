import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runCli } from "../test-spawn";

// Children get the test DB (":memory:" from test-setup) and never LOOKACRAWLER_ALLOW_LOCAL.
const { LOOKACRAWLER_ALLOW_LOCAL: _allowLocal, ...childEnv } = process.env;
const cli = (args: string[]) => runCli(args, { env: childEnv });
const root = join(import.meta.dir, "..");
const CONFIG = "examples/geo/acme.json";
const CAPTURES = "fixtures/geo/captures.json";

describe("CLI: geo", () => {
  test("analyze --no-fetch prints raw Markdown", async () => {
    const r = await cli(["geo", "analyze", CAPTURES, "--config", CONFIG, "--no-fetch"]);
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith("# GEO report: Acme (en-GB)\n")).toBe(true);
    expect(r.stdout).toContain("not_fetched_yet 5");
    expect(r.stdout).not.toContain("AI crawler access");
    // The test database is ":memory:": the report says nothing was kept.
    expect(r.stdout).toContain("were not kept");
  }, 15_000);

  test("analyze --format json prints the data envelope", async () => {
    const r = await cli(["geo", "analyze", "--config", CONFIG, "--format", "json", "--no-fetch", "--limit", "5", CAPTURES]);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ ok: true, skipped: [] });
    expect(out.data.scope).toMatchObject({ brand: "Acme", captures: 3, prompts: 2 });
  }, 15_000);

  test("failures print the error envelope and exit 1", async () => {
    const noConfig = await cli(["geo", "analyze", CAPTURES, "--no-fetch"]);
    expect(noConfig.code).toBe(1);
    expect(JSON.parse(noConfig.stdout)).toMatchObject({ ok: false, status: "error" });
    const usage = await cli(["geo"]);
    expect(usage.code).toBe(1);
    expect(JSON.parse(usage.stdout).reason).toContain("usage:");
    const local = await cli(["geo", "bots", "http://127.0.0.1:9/"]);
    expect(local.code).toBe(1);
    expect(JSON.parse(local.stdout)).toMatchObject({ ok: false, status: "error" });
  }, 30_000);

  test("--help documents geo", async () => {
    const { stdout } = await cli(["--help"]);
    expect(stdout).toContain("geo analyze <file...>");
    expect(stdout).toContain("geo bots <url|domain>");
    expect(stdout).toContain("--no-fetch");
  }, 15_000);
});

describe("MCP: geo tool", () => {
  let client: Client;
  beforeAll(async () => {
    client = new Client({ name: "geo-test", version: "1.0.0" });
    await client.connect(
      new StdioClientTransport({ command: "bun", args: ["index.ts"], cwd: root, env: childEnv as Record<string, string>, stderr: "ignore" })
    );
  }, 20_000);
  afterAll(async () => {
    await client?.close();
  });

  test("is registered and analyzes from paths", async () => {
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("geo");
    const res: any = await client.callTool({
      name: "geo",
      arguments: { action: "analyze", files: [join(root, CAPTURES)], config: join(root, CONFIG), fetch: false },
    });
    expect(res.content[0].text.startsWith("# GEO report: Acme (en-GB)")).toBe(true);
  });

  test("missing arguments answer with the error envelope", async () => {
    const bots: any = await client.callTool({ name: "geo", arguments: { action: "bots" } });
    expect(JSON.parse(bots.content[0].text)).toMatchObject({ ok: false, status: "error" });
    const analyze: any = await client.callTool({ name: "geo", arguments: { action: "analyze", files: [] } });
    expect(JSON.parse(analyze.content[0].text)).toMatchObject({ ok: false, status: "error" });
  });
});

describe("MCP over SSE: geo reads files only under LOOKACRAWLER_GEO_DIR", () => {
  const base = mkdtempSync(join(tmpdir(), "geo-sse-"));
  const inside = join(base, "inside");
  mkdirSync(inside);
  copyFileSync(join(root, CONFIG), join(inside, "acme.json"));
  copyFileSync(join(root, CAPTURES), join(inside, "captures.json"));
  copyFileSync(join(root, CAPTURES), join(base, "outside.json"));
  copyFileSync(join(root, CONFIG), join(base, "outside-config.json"));
  const procs: Array<{ kill(): void }> = [];

  async function serve(port: number, geoDir?: string): Promise<Client> {
    const { LOOKACRAWLER_SSE_TOKEN: _token, LOOKACRAWLER_GEO_DIR: _dir, ...env } = childEnv;
    procs.push(
      Bun.spawn(["bun", "index.ts", "--transport", "sse", "--port", String(port), "--host", "127.0.0.1"], {
        cwd: root,
        env: geoDir ? { ...env, LOOKACRAWLER_GEO_DIR: geoDir } : env,
        stdout: "ignore",
        stderr: "ignore",
      })
    );
    for (let i = 0; i < 75; i++) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break;
      } catch {
        // not ready yet
      }
      await Bun.sleep(200);
    }
    const client = new Client({ name: "geo-sse-test", version: "1.0.0" });
    await client.connect(new SSEClientTransport(new URL(`http://127.0.0.1:${port}/sse`)));
    return client;
  }
  const call = async (client: Client, args: Record<string, unknown>) =>
    ((await client.callTool({ name: "geo", arguments: { action: "analyze", fetch: false, format: "json", ...args } })) as any).content[0].text as string;

  afterAll(() => {
    for (const p of procs) p.kill();
    rmSync(base, { recursive: true, force: true });
  });

  test("without LOOKACRAWLER_GEO_DIR every analyze is refused", async () => {
    const client = await serve(3993);
    try {
      const out = JSON.parse(await call(client, { config: join(inside, "acme.json"), files: [join(inside, "captures.json")] }));
      expect(out).toMatchObject({ ok: false, status: "error" });
      expect(out.reason).toContain("LOOKACRAWLER_GEO_DIR");
    } finally {
      await client.close();
    }
  }, 30_000);

  test("with it: inside files run, an outside file is skipped, an outside config refuses", async () => {
    const client = await serve(3994, inside);
    try {
      const ok = JSON.parse(await call(client, { config: "acme.json", files: ["captures.json", join(base, "outside.json"), "../outside.json"] }));
      expect(ok.ok).toBe(true);
      expect(ok.data.scope).toMatchObject({ brand: "Acme", captures: 3 });
      expect(ok.skipped.map((s: any) => s.file)).toEqual([join(base, "outside.json"), "../outside.json"]);
      expect(JSON.stringify(ok)).not.toContain('"seenKeys"');
      const refused = JSON.parse(await call(client, { config: join(base, "outside-config.json"), files: ["captures.json"] }));
      expect(refused).toMatchObject({ ok: false, status: "error" });
    } finally {
      await client.close();
    }
  }, 30_000);
});
