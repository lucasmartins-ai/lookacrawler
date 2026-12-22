/**
 * Path of the Rust extractor inside a compiled binary, or null when running from
 * source. scripts/build-binary.ts swaps this module for one that embeds the library,
 * so the release stays a single file.
 */
export const embeddedRustLibrary: string | null = null;
