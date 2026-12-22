import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCacheKey } from "./cache.js";
import { processHtmlToMarkdown } from "./extractor.js";
import {
  extractHtmlWithRust,
  isRustExtractorAvailable,
  isRustExtractorDisabled,
  resolveRustExtractorLibraryPath,
} from "./rust-extractor-bridge.js";

describe("Rust Fast-Extraction Engine Bridge (rust-extractor-bridge.ts)", () => {
  test("native Rust shared library loads when compiled and not disabled via env", () => {
    const hasBinary = resolveRustExtractorLibraryPath() !== null;
    if (isRustExtractorDisabled() || !hasBinary) {
      expect(isRustExtractorAvailable()).toBe(false);
    } else {
      expect(isRustExtractorAvailable()).toBe(true);
    }
  });

  test("LOOKACRAWLER_DISABLE_RUST=1 kill-switch bypasses Rust cleanly", () => {
    const html = "<html><body><main><h1>Kill Switch</h1><p>Fallback paragraph content.</p></main></body></html>";
    const prev = process.env.LOOKACRAWLER_DISABLE_RUST;
    try {
      process.env.LOOKACRAWLER_DISABLE_RUST = "1";
      expect(isRustExtractorAvailable()).toBe(false);
      expect(
        extractHtmlWithRust(html, { url: "https://example.com/", linkFormat: "inline", imageMode: "ignore" })
      ).toBeNull();
      const md = processHtmlToMarkdown(html, { url: "https://example.com/" });
      expect(md).toContain("Kill Switch");
      expect(md).toContain("Fallback paragraph content.");
    } finally {
      if (prev === undefined) delete process.env.LOOKACRAWLER_DISABLE_RUST;
      else process.env.LOOKACRAWLER_DISABLE_RUST = prev;
    }
  });

  test("a debug build is never picked: it is slower than the TypeScript extractor", () => {
    expect(resolveRustExtractorLibraryPath() ?? "").not.toContain(join("target", "debug"));
  });

  test("a library that does not load is reported and the TypeScript extractor takes over", async () => {
    const broken = join(mkdtempSync(join(tmpdir(), "lc-rust-")), "broken.lib");
    writeFileSync(broken, "not a library");
    const script = `
      const { processHtmlToMarkdown } = await import("./extractor.js");
      const html = "<html><body><main><h1>Still here</h1></main></body></html>";
      console.log(processHtmlToMarkdown(html, { url: "https://example.com/" }));
      processHtmlToMarkdown(html, { url: "https://example.com/" });`;
    const { LOOKACRAWLER_DISABLE_RUST: _, ...env } = process.env;
    const child = Bun.spawn(["bun", "-e", script], {
      cwd: import.meta.dir,
      env: { ...env, LOOKACRAWLER_RUST_LIB: broken },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(out).toContain("Still here");
    expect(err.match(/did not load/g)).toHaveLength(1);
    expect(err).toContain(broken);
  });

  test("the cache keeps pages of the two extractors apart", () => {
    const prev = process.env.LOOKACRAWLER_DISABLE_RUST;
    const page = { url: "https://example.com/" };
    try {
      delete process.env.LOOKACRAWLER_DISABLE_RUST;
      const native = buildCacheKey(page);
      const hasRust = isRustExtractorAvailable();
      process.env.LOOKACRAWLER_DISABLE_RUST = "1";
      expect(buildCacheKey(page) !== native).toBe(hasRust);
    } finally {
      if (prev === undefined) delete process.env.LOOKACRAWLER_DISABLE_RUST;
      else process.env.LOOKACRAWLER_DISABLE_RUST = prev;
    }
  });

  test("preserves fenced code blocks, nested lists, blockquotes, and inline formatting", () => {
    const html = `
      <!DOCTYPE html>
      <html>
        <body>
          <main>
            <article>
              <h1>Engineering Deep Dive</h1>
              <p>Use <strong>strict</strong> <em>typing</em> with <code>const x = 1</code> and <del>legacy</del> APIs.</p>
              <blockquote><p>Measure before optimizing.</p></blockquote>
              <pre><code class="language-ts">export function add(a: number, b: number): number {
  return a + b;
}</code></pre>
              <ul>
                <li>First item
                  <ul>
                    <li>Nested sub-item</li>
                  </ul>
                </li>
                <li>Second item</li>
              </ul>
              <ol start="3">
                <li>Step three</li>
                <li>Step four</li>
              </ol>
            </article>
          </main>
        </body>
      </html>
    `;

    const md = processHtmlToMarkdown(html, { url: "https://example.com/deep-dive" });
    expect(md).toContain("**strict**");
    expect(md).toContain("_typing_");
    expect(md).toContain("`const x = 1`");
    expect(md).toContain("~legacy~");
    expect(md).toContain("> Measure before optimizing.");
    expect(md).toMatch(/```(?:ts)?\nexport function add\(a: number, b: number\): number \{/);
    expect(md).toContain("Nested sub-item");
    expect(md).toMatch(/3\.\s+Step three/);
    expect(md).toMatch(/4\.\s+Step four/);
  });

  test("handles empty HTML, unicode, and interior NUL bytes safely without crashing", () => {
    expect(processHtmlToMarkdown("", { url: "https://example.com/" })).toBe("");
    const tricky = "<html><body><main><p>Olá\0 mundo — café 🚀 com acentuação.</p></main></body></html>";
    const md = processHtmlToMarkdown(tricky, { url: "https://example.com/" });
    expect(md).toContain("Olá");
    expect(md).toContain("café 🚀 com acentuação.");
  });

  test("delegates invalid URL to TS pipeline consistently", () => {
    expect(
      extractHtmlWithRust("<p>hi</p>", { url: "not-a-valid-url", linkFormat: "inline", imageMode: "ignore" })
    ).toBeNull();
    expect(() => processHtmlToMarkdown("<p>hi</p>", { url: "not-a-valid-url" })).toThrow();
  });
});
