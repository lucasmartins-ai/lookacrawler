import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { fetchDocument } from "./extractor";

// The SEO audit needs every redirect hop and the final status/headers, also
// when the chain ends in an error page.
describe("fetchDocument redirect hops, status and headers", () => {
  let server: ReturnType<typeof Bun.serve>;
  let base: string;

  beforeAll(() => {
    process.env.LOOKACRAWLER_ALLOW_LOCAL = "true";
    server = Bun.serve({
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        const go = (status: number, to: string) => new Response(null, { status, headers: { Location: to } });
        if (path === "/a") return go(301, "/b");
        if (path === "/b") return go(302, `${base}/c`);
        if (path === "/c") return new Response("<html><body>ok</body></html>", { headers: { "Content-Type": "text/html", "X-Robots-Tag": "noindex" } });
        if (path === "/x") return go(301, "/y");
        if (path === "/loop") return go(302, "/loop");
        return new Response("missing", { status: 404, headers: { "Content-Type": "text/html" } });
      },
    });
    base = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    delete process.env.LOOKACRAWLER_ALLOW_LOCAL;
    server.stop(true);
  });

  test("reports each hop, the final status and the response headers", async () => {
    const hops: Array<{ url: string; status: number; to: string }> = [];
    const doc = await fetchDocument(`${base}/a`, { onRedirect: (hop) => hops.push(hop) });
    expect(hops).toEqual([
      { url: `${base}/a`, status: 301, to: `${base}/b` },
      { url: `${base}/b`, status: 302, to: `${base}/c` },
    ]);
    expect(doc.url).toBe(`${base}/c`);
    expect(doc.status).toBe(200);
    expect(doc.headers?.get("x-robots-tag")).toBe("noindex");
  });

  test("hops are reported when the chain ends in an error", async () => {
    const hops: Array<{ url: string; status: number; to: string }> = [];
    await expect(fetchDocument(`${base}/x`, { onRedirect: (hop) => hops.push(hop) })).rejects.toThrow(/^HTTP 404/);
    expect(hops).toEqual([{ url: `${base}/x`, status: 301, to: `${base}/y` }]);
  });

  test("a redirect loop reports its hops and stops at the limit", async () => {
    const hops: Array<{ url: string; status: number; to: string }> = [];
    await expect(fetchDocument(`${base}/loop`, { onRedirect: (hop) => hops.push(hop) })).rejects.toThrow(/redirect limit exceeded/);
    expect(hops.length).toBe(6);
  });
});
