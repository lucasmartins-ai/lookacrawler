import { dlopen, FFIType, CString, type Pointer } from "bun:ffi";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImageMode, LinkFormat } from "./extractor.js";
import { embeddedRustLibrary } from "./rust-extractor-embedded.js";

const FFI_STATUS_OK = 0;

interface RustExtractorLib {
  symbols: {
    extract_markdown_ffi: (
      htmlPtr: Uint8Array | null,
      htmlLen: number,
      urlPtr: Uint8Array | null,
      urlLen: number,
      selectorPtr: Uint8Array | null,
      selectorLen: number,
      linkFormat: number,
      imageMode: number,
      outStatus: Uint8Array
    ) => Pointer | null;
    free_rust_string: (p: Pointer | null) => void;
  };
}

let cachedLib: RustExtractorLib | null | undefined;
const statusBuf = new Uint8Array(1);

function libFileName(): string {
  if (process.platform === "darwin") return "liblookacrawler_extractor.dylib";
  if (process.platform === "win32") return "lookacrawler_extractor.dll";
  return "liblookacrawler_extractor.so";
}

function resolveLibraryPath(): string | null {
  const envPath = process.env.LOOKACRAWLER_RUST_LIB?.trim();
  if (envPath && existsSync(envPath)) return envPath;
  if (embeddedRustLibrary) return embeddedRustLibrary;

  // Release builds only: a debug build is slower than the TypeScript extractor
  // (66 KB page: 217 ms against 110 ms; release 15 ms).
  const fileName = libFileName();
  const candidates = [
    join(import.meta.dir, "rust-extractor", "target", "release", fileName),
    join(import.meta.dir, "dist", fileName),
    join(dirname(process.execPath), fileName),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function getRustLib(): RustExtractorLib | null {
  if (cachedLib !== undefined) return cachedLib;

  const libPath = resolveLibraryPath();
  if (!libPath) {
    cachedLib = null;
    return null;
  }

  try {
    cachedLib = dlopen(libPath, {
      extract_markdown_ffi: {
        args: [
          FFIType.ptr,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.ptr,
          FFIType.u32,
          FFIType.u8,
          FFIType.u8,
          FFIType.ptr,
        ],
        returns: FFIType.ptr,
      },
      free_rust_string: {
        args: [FFIType.ptr],
        returns: FFIType.void,
      },
    }) as unknown as RustExtractorLib;
    return cachedLib;
  } catch (err: any) {
    // The TypeScript extractor takes over, but say so: a library built for another
    // platform or a newer glibc would otherwise go unnoticed.
    console.error(`lookacrawler: Rust extractor at ${libPath} did not load (${err?.message || err}); using the TypeScript extractor.`);
    cachedLib = null;
    return null;
  }
}

export function resolveRustExtractorLibraryPath(): string | null {
  return resolveLibraryPath();
}

export function isRustExtractorDisabled(): boolean {
  const flag = process.env.LOOKACRAWLER_DISABLE_RUST;
  return flag === "1" || flag === "true";
}

export function isRustExtractorAvailable(): boolean {
  return !isRustExtractorDisabled() && getRustLib() !== null;
}

function encodeLinkFormat(fmt: LinkFormat): number {
  if (fmt === "references") return 1;
  if (fmt === "strip") return 2;
  return 0;
}

function encodeImageMode(mode: ImageMode): number {
  if (mode === "alt_only") return 1;
  if (mode === "markdown") return 2;
  return 0;
}

/**
 * Run the native Rust single-pass HTML-to-Markdown extractor via `bun:ffi`.
 *
 * Returns `null` when disabled (`LOOKACRAWLER_DISABLE_RUST=1`), when the shared
 * library is unavailable, or when Rust explicitly delegates an edge case back
 * to the TypeScript reference implementation.
 */
export function extractHtmlWithRust(
  rawHtml: string,
  options: {
    url: string;
    cssSelector?: string;
    linkFormat: LinkFormat;
    imageMode: ImageMode;
  }
): string | null {
  if (isRustExtractorDisabled()) return null;

  const lib = getRustLib();
  if (!lib) return null;

  const htmlBuf = Buffer.from(rawHtml, "utf8");
  const urlBuf = Buffer.from(options.url, "utf8");
  const selectorStr = options.cssSelector ?? "";
  const selectorBuf = selectorStr.length > 0 ? Buffer.from(selectorStr, "utf8") : null;

  // Guard u32 length ABI limit
  if (
    htmlBuf.byteLength > 0xffffffff ||
    urlBuf.byteLength > 0xffffffff ||
    (selectorBuf && selectorBuf.byteLength > 0xffffffff)
  ) {
    return null;
  }

  statusBuf[0] = 255;
  const outPtr = lib.symbols.extract_markdown_ffi(
    htmlBuf.byteLength > 0 ? htmlBuf : null,
    htmlBuf.byteLength,
    urlBuf.byteLength > 0 ? urlBuf : null,
    urlBuf.byteLength,
    selectorBuf && selectorBuf.byteLength > 0 ? selectorBuf : null,
    selectorBuf ? selectorBuf.byteLength : 0,
    encodeLinkFormat(options.linkFormat),
    encodeImageMode(options.imageMode),
    statusBuf
  );

  if (!outPtr) {
    return null;
  }

  try {
    if (statusBuf[0] !== FFI_STATUS_OK) {
      return null;
    }
    return new CString(outPtr).toString();
  } finally {
    lib.symbols.free_rust_string(outPtr);
  }
}
