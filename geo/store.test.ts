import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Capture } from "./capture";
import { GeoStore } from "./store";

const capture = (id: string, market = "en-GB"): Capture => ({
  id,
  engine: "chatgpt",
  model: null,
  source: "captures-json",
  capturedAt: "2026-12-10T10:00:00.000Z",
  market,
  prompt: "best tool",
  answer: "Rival.",
  queries: ["best tool 2026"],
  retrieved: null,
  cited: [{ url: "https://rival.example/", domain: "rival.example", title: null, snippet: null }],
});

describe("GeoStore", () => {
  test("captures are kept per brand and deduplicated by id", () => {
    const store = new GeoStore(new Database(":memory:"));
    expect(store.saveCaptures("acme.example", [capture("a"), capture("b")])).toBe(2);
    expect(store.saveCaptures("acme.example", [capture("a")])).toBe(0);
    expect(store.saveCaptures("other.example", [capture("a")])).toBe(1);
    expect(store.saveCaptures("acme.example", [capture("c", "pt-BR")])).toBe(1);

    const stored = store.captures("acme.example", "en-GB");
    expect(stored.map((c) => c.id)).toEqual(["a", "b"]);
    expect(stored[0]).toEqual(capture("a"));
  });

  test("pages round-trip, failures without features", () => {
    const store = new GeoStore(new Database(":memory:"));
    store.savePage({ url: "https://x.example/", fetchedAt: 1, status: "robots", page: null });
    expect(store.page("https://x.example/")).toEqual({ url: "https://x.example/", fetchedAt: 1, status: "robots", page: null });
    store.savePage({ url: "https://x.example/", fetchedAt: 2, status: "http_404", page: null });
    expect(store.page("https://x.example/")!.status).toBe("http_404");
    expect(store.page("https://missing.example/")).toBeNull();
  });
});
