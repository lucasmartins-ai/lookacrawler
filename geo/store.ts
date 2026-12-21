/**
 * GEO tables in the lookacrawler SQLite database. Cache pruning never touches
 * them: captures are history, pages are reused until --max-age.
 */

import type { Database } from "bun:sqlite";
import type { Capture, Source } from "./capture.js";
import type { PageExtract } from "./features.js";

export type PageStatus = "ok" | "robots" | "robots_unreachable" | "blocked" | "not_html" | "error" | `http_${number}`;

export interface PageRow {
  url: string;
  fetchedAt: number;
  status: PageStatus;
  /** Present when status is "ok". */
  page: PageExtract | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS geo_capture (
  brand TEXT NOT NULL,
  id TEXT NOT NULL,
  engine TEXT NOT NULL,
  model TEXT,
  source TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  market TEXT NOT NULL,
  prompt TEXT NOT NULL,
  answer TEXT NOT NULL,
  queries TEXT,
  retrieved TEXT,
  cited TEXT NOT NULL,
  ingested_at INTEGER NOT NULL,
  PRIMARY KEY (brand, id)
);
CREATE INDEX IF NOT EXISTS geo_capture_brand_market ON geo_capture (brand, market);
CREATE TABLE IF NOT EXISTS geo_page (
  url TEXT PRIMARY KEY,
  fetched_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  page TEXT
);
`;

interface CaptureRecord {
  id: string;
  engine: string;
  model: string | null;
  source: string;
  captured_at: string;
  market: string;
  prompt: string;
  answer: string;
  queries: string | null;
  retrieved: string | null;
  cited: string;
}

export class GeoStore {
  /** persistent false: an in-memory fallback, nothing outlives the run. */
  constructor(
    private readonly db: Database,
    readonly persistent = true
  ) {
    db.exec(SCHEMA);
  }

  /** Inserts captures for a brand; ids already stored are kept as they are. Returns how many were new. */
  saveCaptures(brand: string, captures: Capture[]): number {
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO geo_capture
       (brand, id, engine, model, source, captured_at, market, prompt, answer, queries, retrieved, cited, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const now = Date.now();
    let added = 0;
    this.db.transaction(() => {
      for (const c of captures) {
        const result = insert.run(
          brand,
          c.id,
          c.engine,
          c.model,
          c.source,
          c.capturedAt,
          c.market,
          c.prompt,
          c.answer,
          c.queries === null ? null : JSON.stringify(c.queries),
          c.retrieved === null ? null : JSON.stringify(c.retrieved),
          JSON.stringify(c.cited),
          now
        );
        added += result.changes;
      }
    })();
    return added;
  }

  captures(brand: string, market: string): Capture[] {
    const rows = this.db
      .query<CaptureRecord, [string, string]>(
        `SELECT id, engine, model, source, captured_at, market, prompt, answer, queries, retrieved, cited
         FROM geo_capture WHERE brand = ? AND market = ? ORDER BY captured_at, id`
      )
      .all(brand, market);
    return rows.map((r) => ({
      id: r.id,
      engine: r.engine as Capture["engine"],
      model: r.model,
      source: r.source as Capture["source"],
      capturedAt: r.captured_at,
      market: r.market,
      prompt: r.prompt,
      answer: r.answer,
      queries: r.queries === null ? null : (JSON.parse(r.queries) as string[]),
      retrieved: r.retrieved === null ? null : (JSON.parse(r.retrieved) as Source[]),
      cited: JSON.parse(r.cited) as Source[],
    }));
  }

  savePage(row: PageRow): void {
    this.db
      .prepare(`INSERT OR REPLACE INTO geo_page (url, fetched_at, status, page) VALUES (?, ?, ?, ?)`)
      .run(row.url, row.fetchedAt, row.status, row.page === null ? null : JSON.stringify(row.page));
  }

  page(url: string): PageRow | null {
    const r = this.db
      .query<{ url: string; fetched_at: number; status: string; page: string | null }, [string]>(
        `SELECT url, fetched_at, status, page FROM geo_page WHERE url = ?`
      )
      .get(url);
    if (!r) return null;
    return {
      url: r.url,
      fetchedAt: r.fetched_at,
      status: r.status as PageStatus,
      page: r.page === null ? null : (JSON.parse(r.page) as PageExtract),
    };
  }
}

/** Store on the shared lookacrawler database (LOOKACRAWLER_DB_PATH). */
export async function openGeoStore(): Promise<GeoStore> {
  const { db } = await import("../cache.js");
  if (db) return new GeoStore(db, process.env.LOOKACRAWLER_DB_PATH?.trim() !== ":memory:");
  // cache.ts already logged why the file did not open; this run still reports, it just keeps nothing.
  const { Database } = await import("bun:sqlite");
  console.error("lookacrawler geo: database unavailable, captures from this run are not kept.");
  return new GeoStore(new Database(":memory:"), false);
}
