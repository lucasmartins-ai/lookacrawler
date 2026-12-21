import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPaths, readCappedFile } from "./files";

const base = mkdtempSync(join(tmpdir(), "geo-files-"));
const root = join(base, "geo");
mkdirSync(root);
writeFileSync(join(root, "c.json"), "{}");
writeFileSync(join(base, "secret.json"), '{"token":"x"}');
symlinkSync(join(base, "secret.json"), join(root, "link.json"));
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("checkPaths", () => {
  test("stdio: any path passes untouched", async () => {
    expect(await checkPaths(["/etc/hosts"], { mode: "any" })).toEqual(["/etc/hosts"]);
  });

  test("SSE: only files under the root, relative paths resolve against it", async () => {
    const [p] = await checkPaths(["c.json"], { mode: "confined", root });
    expect(p.endsWith(join("geo", "c.json"))).toBe(true);
    for (const bad of [join(base, "secret.json"), "../secret.json", "link.json", "missing.json"]) {
      await expect(checkPaths([bad], { mode: "confined", root })).rejects.toThrow(/outside LOOKACRAWLER_GEO_DIR/);
    }
  });

  test("SSE without a root refuses everything", async () => {
    await expect(checkPaths(["c.json"], { mode: "confined", root: undefined })).rejects.toThrow(/LOOKACRAWLER_GEO_DIR/);
  });
});

describe("readCappedFile", () => {
  test("reads a small regular file; refuses directories and large files", async () => {
    expect(await readCappedFile(join(root, "c.json"), 100, "Config")).toBe("{}");
    await expect(readCappedFile(root, 100, "Config")).rejects.toThrow(/not a regular file/);
    await expect(readCappedFile(join(base, "secret.json"), 5, "Config")).rejects.toThrow(/limit/);
  });
});
