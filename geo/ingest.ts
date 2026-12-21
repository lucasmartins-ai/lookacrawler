/**
 * File in, captures out. Each adapter tries its own shape; the first match
 * wins. A file nobody recognizes comes back as unknown_shape with the keys we
 * saw, so the operator can tell us what changed.
 */

import { stat, readFile } from "node:fs/promises";
import { capturesFromJson, type Capture } from "./capture.js";

export type IngestResult =
  | { ok: true; file: string; captures: Capture[] }
  | { ok: false; file: string; status: "unknown_shape"; seenKeys: string[] }
  | { ok: false; file: string; status: "error"; reason: string };

const DEFAULT_MAX_MB = 200;

export function maxInputBytes(): number {
  const mb = Number(process.env.LOOKACRAWLER_GEO_MAX_HAR_MB);
  return (Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_MB) * 1024 * 1024;
}

export async function ingestFile(file: string, market: string): Promise<IngestResult> {
  let value: unknown;
  try {
    const info = await stat(file);
    if (!info.isFile()) return { ok: false, file, status: "error", reason: "Not a regular file." };
    const size = info.size;
    if (size > maxInputBytes()) {
      return {
        ok: false,
        file,
        status: "error",
        reason: `File is ${Math.ceil(size / 1024 / 1024)} MB, above LOOKACRAWLER_GEO_MAX_HAR_MB (${maxInputBytes() / 1024 / 1024} MB).`,
      };
    }
    value = JSON.parse(await readFile(file, "utf8"));
  } catch (err) {
    return { ok: false, file, status: "error", reason: err instanceof Error ? err.message : String(err) };
  }

  const own = capturesFromJson(value, market);
  if (own) return { ok: true, file, captures: own };

  return { ok: false, file, status: "unknown_shape", seenKeys: topKeys(value) };
}

function topKeys(value: unknown): string[] {
  if (Array.isArray(value)) return ["(array)"];
  if (value && typeof value === "object") return Object.keys(value).slice(0, 50);
  return [`(${typeof value})`];
}
