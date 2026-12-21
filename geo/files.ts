/**
 * Local file access for geo. Over SSE a remote client names the paths, so
 * they must sit under LOOKACRAWLER_GEO_DIR; over stdio the caller already has
 * the machine. Reads are capped and regular files only (no /dev/zero, FIFOs).
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";

export type FileAccess = { mode: "any" } | { mode: "confined"; root: string | undefined };

export async function readCappedFile(path: string, maxBytes: number, label: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error(`${label} is not a regular file.`);
  if (info.size > maxBytes) {
    throw new Error(`${label} is ${Math.ceil(info.size / 1024 / 1024)} MB, above the ${Math.ceil(maxBytes / 1024 / 1024)} MB limit.`);
  }
  return readFile(path, "utf8");
}

/** Resolves every path, or throws when one falls outside the confined root. */
export async function checkPaths(paths: string[], access: FileAccess): Promise<string[]> {
  if (access.mode === "any") return paths;
  if (!access.root) throw new Error("Over SSE, geo reads files only under LOOKACRAWLER_GEO_DIR, which is not set.");
  const root = await realpath(resolve(access.root));
  const out: string[] = [];
  for (const path of paths) {
    let real: string;
    try {
      real = await realpath(resolve(root, path));
    } catch {
      throw new Error("A path is missing or outside LOOKACRAWLER_GEO_DIR.");
    }
    if (real !== root && !real.startsWith(root + sep)) throw new Error("A path is missing or outside LOOKACRAWLER_GEO_DIR.");
    out.push(real);
  }
  return out;
}
