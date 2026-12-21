import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { captureId, capturesFromJson, domainOf, hostMatches, loadBrandConfig, normalizeUrl, parseBrandConfig } from "./capture";

const root = join(import.meta.dir, "..");

describe("normalizeUrl", () => {
  test("drops the fragment, utm_* parameters and an empty query", () => {
    expect(normalizeUrl("https://a.example/x?utm_source=chatgpt.com#top")).toBe("https://a.example/x");
    expect(normalizeUrl("https://a.example/x?id=2&UTM_medium=y")).toBe("https://a.example/x?id=2");
  });

  test("keeps every other part of the query as it was", () => {
    expect(normalizeUrl("https://a.example/?q=what?")).toBe("https://a.example/?q=what?");
    expect(normalizeUrl("https://a.example/?q=a%20b&x=1")).toBe("https://a.example/?q=a%20b&x=1");
    expect(normalizeUrl("https://a.example/x?")).toBe("https://a.example/x");
    expect(normalizeUrl("https://a.example/x?utm_source=a")).toBe("https://a.example/x");
  });

  test("refuses what is not http(s)", () => {
    expect(normalizeUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeUrl("not a url")).toBeNull();
  });

  test("domainOf strips www", () => {
    expect(domainOf("https://www.reddit.com/r/x")).toBe("reddit.com");
  });
});

describe("hostMatches", () => {
  test("matches the domain and its subdomains only", () => {
    expect(hostMatches("blog.acme.example", "acme.example")).toBe(true);
    expect(hostMatches("www.acme.example", "acme.example")).toBe(true);
    expect(hostMatches("notacme.example", "acme.example")).toBe(false);
  });
});

describe("brand config", () => {
  test("the shipped example parses", async () => {
    const config = await loadBrandConfig(join(root, "examples/geo/acme.json"));
    expect(config.brand.domains).toEqual(["acme.example"]);
    expect(config.competitors.map((c) => c.name)).toEqual(["Rival", "Northwind"]);
  });

  test("domains are normalized", () => {
    const config = parseBrandConfig({ brand: { name: "X", domains: ["https://www.X.example/path"] }, market: "pt-BR" });
    expect(config.brand.domains).toEqual(["x.example"]);
    expect(config.competitors).toEqual([]);
  });

  test("errors name the field", () => {
    expect(() => parseBrandConfig({ brand: { name: "X", domains: ["x.example"] }, market: "brazil" })).toThrow(/market/);
    expect(() => parseBrandConfig({ brand: { name: "X", domains: [] }, market: "pt-BR" })).toThrow(/brand\.domains/);
  });
});

describe("captures-json", () => {
  test("reads the fixture, normalizes and deduplicates sources", () => {
    const captures = capturesFromJson(JSON.parse(readFileSync(join(root, "fixtures/geo/captures.json"), "utf8")), "en-GB")!;
    expect(captures).toHaveLength(3);
    expect(captures[0].retrieved![0]).toEqual({ url: "https://reviews.example/best-tools", domain: "reviews.example", title: "7 Best Project Tools", snippet: null });
    expect(captures[0].source).toBe("captures-json");
    expect(captures[0].market).toBe("en-GB");
    // c3 has no queries and no retrieved field: unknown, not empty.
    expect(captures[2].queries).toBeNull();
    expect(captures[2].retrieved).toBeNull();
  });

  test("a bare array works; anything else is not this format", () => {
    expect(capturesFromJson([{ id: "a", capturedAt: "2026-01-01", prompt: "p" }], "en-GB")).toHaveLength(1);
    expect(capturesFromJson({ mapping: {} }, "en-GB")).toBeNull();
    expect(capturesFromJson([{ id: "a", capturedAt: "yesterday", prompt: "p" }], "en-GB")).toBeNull();
  });
});

test("captureId is stable and separates its parts", () => {
  expect(captureId("conv", "msg")).toBe(captureId("conv", "msg"));
  expect(captureId("conv", "msg")).not.toBe(captureId("convm", "sg"));
  expect(captureId("conv", "msg")).toHaveLength(24);
});
