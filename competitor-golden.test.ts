import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { auditHtml } from "./competitor-intelligence.js";

// Characterization: auditHtml's JSON for these pages must not change when its
// parser does. Regenerate only on purpose: CI_GOLDEN_UPDATE=1 bun test competitor-golden.test.ts
const DIR = join(import.meta.dir, "fixtures", "competitor");
const PAGES: Array<[string, string]> = [
  ["good", "https://studio.example/"],
  ["bare", "http://bare.example/"],
  ["footer-contacts", "https://harbour.example/"],
  ["booking-iframe", "https://barbearia.example/"],
  ["no-head", "https://oficina.example/"],
];

describe("auditHtml golden files", () => {
  // summaryMarkdown comes from extractPage, which uses the native Rust converter
  // whenever rust-extractor/target holds a build. The goldens pin the TypeScript one.
  let prev: string | undefined;
  beforeAll(() => {
    prev = process.env.LOOKACRAWLER_DISABLE_RUST;
    process.env.LOOKACRAWLER_DISABLE_RUST = "1";
  });
  afterAll(() => {
    if (prev === undefined) delete process.env.LOOKACRAWLER_DISABLE_RUST;
    else process.env.LOOKACRAWLER_DISABLE_RUST = prev;
  });

  for (const [name, url] of PAGES) {
    test(name, () => {
      const html = readFileSync(join(DIR, `${name}.html`), "utf8");
      const actual = `${JSON.stringify(auditHtml(html, url), null, 2)}\n`;
      const file = join(DIR, `${name}.json`);
      if (process.env.CI_GOLDEN_UPDATE === "1") writeFileSync(file, actual);
      expect(actual).toBe(readFileSync(file, "utf8"));
    });
  }
});
