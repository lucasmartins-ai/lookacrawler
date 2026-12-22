import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { extractFast } from "./extractor.js";

let server: ReturnType<typeof Bun.serve>;
let base: string;
const cookies: Array<string | null> = [];
const hits: Record<string, number> = {};
const page = `<html><body><main><h1>Ok</h1><p>${"Conteúdo da página. ".repeat(15)}</p></main></body></html>`;

beforeAll(() => {
  process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      hits[path] = (hits[path] ?? 0) + 1;
      cookies.push(req.headers.get("cookie"));
      if (path === "/busy" && hits[path] === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "2" } });
      if (path === "/closed") return new Response("slow down", { status: 429, headers: { "Retry-After": "3600" } });
      return new Response(page, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    },
  });
  base = `http://localhost:${server.port}`;
});

afterAll(() => {
  server.stop(true);
  delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
});

describe("cookies", () => {
  test("values are sent as given", async () => {
    cookies.length = 0;
    await extractFast({ url: `${base}/`, maxRetries: 1, cookies: { sid: "abc==", path: "/a/b+c", q: "a%20b" } });
    expect(cookies).toEqual(["sid=abc==; path=/a/b+c; q=a%20b"]);
  });

  test("a value that would add another cookie or header is refused at once, without echoing it", async () => {
    cookies.length = 0;
    for (const value of ["s3cret; admin=1", "s3cret\r\nX-Evil: 1"]) {
      const error = await extractFast({ url: `${base}/`, maxRetries: 3, cookies: { sid: value } }).then(() => null, (e: Error) => e);
      expect(error?.message).toContain('Cookie "sid"');
      expect(error?.message).not.toContain("s3cret");
    }
    await expect(extractFast({ url: `${base}/`, cookies: { "a=b": "1" } })).rejects.toThrow("Invalid cookie name");
    expect(cookies).toEqual([]);
  });
});

describe("Retry-After", () => {
  test("the next attempt waits as long as the server asked", async () => {
    const started = performance.now();
    expect(await extractFast({ url: `${base}/busy`, maxRetries: 2 })).toContain("Conteúdo");
    expect(performance.now() - started).toBeGreaterThanOrEqual(1950);
    expect(hits["/busy"]).toBe(2);
  });

  test("a wait longer than the cap fails now instead of knocking again", async () => {
    await expect(extractFast({ url: `${base}/closed`, maxRetries: 3 })).rejects.toThrow("429");
    expect(hits["/closed"]).toBe(1);
  });
});
