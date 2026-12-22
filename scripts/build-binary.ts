/**
 * Single-file binary: `bun scripts/build-binary.ts <bun-target> [outfile]`,
 * e.g. bun-darwin-arm64 or bun-linux-x64. Playwright stays external (deep mode
 * loads it on first use and says how to install it when it is missing).
 *
 * The Rust extractor is embedded, so its release library for the target must be
 * built first: `bun run build:rust` for this machine, or
 * `cargo build --release --target <triple>` for another one. `--without-rust`
 * builds a binary that only has the TypeScript extractor.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";

const withoutRust = process.argv.includes("--without-rust");
const [target = "bun-darwin-arm64", outfile = join("dist", `lookacrawler-${target.replace(/^bun-/, "")}`)] =
  process.argv.slice(2).filter((arg) => !arg.startsWith("--"));

const RUST_LIBRARIES: Record<string, { triple: string; file: string }> = {
  "bun-darwin-arm64": { triple: "aarch64-apple-darwin", file: "liblookacrawler_extractor.dylib" },
  "bun-linux-x64": { triple: "x86_64-unknown-linux-gnu", file: "liblookacrawler_extractor.so" },
};

/** The library for `target`. A missing one stops the build: the binary would be slower and nobody would know. */
function findRustLibrary(): string {
  const library = RUST_LIBRARIES[target];
  if (!library) throw new Error(`no Rust extractor is set up for ${target}; add it to RUST_LIBRARIES or pass --without-rust`);
  const targetDir = join(import.meta.dir, "..", "rust-extractor", "target");
  const candidates = [join(targetDir, library.triple, "release", library.file)];
  if (target === `bun-${process.platform}-${process.arch}`) candidates.push(join(targetDir, "release", library.file));
  const found = candidates.find((path) => existsSync(path));
  if (!found) throw new Error(`Rust extractor for ${target} not found. Looked in:\n  ${candidates.join("\n  ")}\nBuild it first (bun run build:rust), or pass --without-rust.`);
  return found;
}

const embedRustLibrary: import("bun").BunPlugin = {
  name: "embed-rust-library",
  setup(build) {
    const library = findRustLibrary();
    build.onLoad({ filter: /rust-extractor-embedded\.ts$/ }, () => ({
      loader: "ts",
      contents: `import library from ${JSON.stringify(library)} with { type: "file" };\nexport const embeddedRustLibrary: string | null = library;`,
    }));
  },
};

// css-tree (via jsdom's cssstyle) loads its data with createRequire("../data/*.json")
// at runtime, which the compiled binary cannot resolve. Its dist build inlines that data.
const cssTreeDist: import("bun").BunPlugin = {
  name: "css-tree-dist",
  setup(build) {
    build.onResolve({ filter: /^css-tree$/ }, () => ({ path: require.resolve("css-tree/dist/csstree.esm.js") }));
  },
};

const result = await Bun.build({
  entrypoints: [join(import.meta.dir, "..", "cli.ts")],
  compile: { target: target as any, outfile },
  external: ["playwright", "playwright-core"],
  plugins: withoutRust ? [cssTreeDist] : [cssTreeDist, embedRustLibrary],
  // minify: --version 0.19 s / 85 MB -> 0.14 s / 70 MB. bytecode: true breaks extract
  // ("Expected CommonJS module to have a function wrapper"), so it stays off.
  minify: true,
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
console.log(`built ${outfile}`);
