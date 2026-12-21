/** Markdown helpers shared by the GEO and SEO reports. */

/**
 * A URL short enough for a table cell: host without www plus path, at most 80
 * characters. With `host`, a URL on that host prints as its path alone.
 */
export function shortUrl(url: string, host?: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url.length > 80 ? `${url.slice(0, 79)}…` : url;
  }
  const sameHost = host !== undefined && u.hostname === host;
  const text = sameHost
    ? `${u.pathname}${u.search}`
    : `${u.hostname.replace(/^www\./, "")}${u.pathname === "/" ? "" : u.pathname}${u.search}`;
  return text.length > 80 ? `${text.slice(0, 79)}…` : text;
}

const cell = (s: string) => s.replace(/\|/g, "\\|").replace(/\s+/g, " ");

export function table(header: string[], rows: string[][]): string {
  return [`| ${header.join(" | ")} |`, `|${header.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
}

export function more(total: number, limit: number): string {
  return total > limit ? `\n${total - limit} more rows (raise --limit).` : "";
}
