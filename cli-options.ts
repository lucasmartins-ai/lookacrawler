/**
 * The options each CLI command accepts, and the checks made before it runs.
 *
 * One table drives both the validation and the split between options and
 * positional arguments. Without it a typo was dropped in silence: `--limt 5`
 * ran with the default limit, `--concurrency abc` enriched nothing and exited 0,
 * and `init --dryrun` wrote the config files it was asked only to preview.
 */

/** "switch" takes no value; "text" takes any; an array lists the accepted values. */
type OptionSpec = "switch" | "text" | readonly string[] | { min: number; max?: number; decimals?: boolean };
type OptionTable = Record<string, OptionSpec>;

const COUNT: OptionSpec = { min: 1 };
const MODE = { "--mode": ["fast", "deep"] } satisfies OptionTable;
const OUTPUT = { "--output": "text", "-o": "text" } satisfies OptionTable;
const MARKDOWN = {
  "--link-format": ["inline", "references", "strip"],
  "--image-mode": ["markdown", "alt_only", "ignore"],
} satisfies OptionTable;
const FORMAT = { "--format": ["md", "json"] } satisfies OptionTable;
const URL_FILTERS = { "--include": "text", "--exclude": "text", "--ignore-robots": "switch" } satisfies OptionTable;
/** These commands always print JSON; the flag is accepted because callers add it out of habit. */
const JSON_ONLY = { "--json": "switch" } satisfies OptionTable;

/** Accepted by every command. */
const GLOBAL: OptionTable = { "--no-escalate": "switch" };

/** `serve` is absent: it forwards its arguments to the server, which reads them itself. */
export const COMMAND_OPTIONS: Record<string, OptionTable> = {
  init: { "--dry-run": "switch" },
  extract: {
    ...MODE,
    ...MARKDOWN,
    ...OUTPUT,
    "--selector": "text",
    "--css-selector": "text",
    "--proxy": "text",
    "--max-retries": { min: 0 },
    "--json": "switch",
    "--jina-format": "switch",
    "--no-cache": "switch",
  },
  contacts: { ...OUTPUT, ...JSON_ONLY, "--no-deep": "switch", "--concurrency": COUNT },
  places: { ...OUTPUT, ...JSON_ONLY, "--limit": COUNT, "--csv": "switch", "--excel": "switch" },
  map: { ...OUTPUT, ...JSON_ONLY, ...URL_FILTERS, "--max-urls": COUNT },
  crawl: {
    ...MODE,
    ...MARKDOWN,
    ...OUTPUT,
    ...JSON_ONLY,
    ...URL_FILTERS,
    "--max-depth": { min: 0 },
    "--max-pages": COUNT,
    "--concurrency": COUNT,
  },
  batch: { ...MODE, ...OUTPUT, ...JSON_ONLY, "--concurrency": COUNT, "--selector": "text" },
  structured: { ...MODE, ...OUTPUT, ...JSON_ONLY, "--schema": "text", "--no-metadata": "switch", "--include-markdown": "switch" },
  maps: {
    ...OUTPUT,
    ...JSON_ONLY,
    "--location": "text",
    "--limit": COUNT,
    "--lang": "text",
    "--email": "switch",
    "--reviews": "switch",
  },
  enrich: { ...MODE, ...OUTPUT, ...JSON_ONLY, "--title": "text" },
  "enrich-batch": { ...MODE, ...OUTPUT, ...JSON_ONLY, "--concurrency": COUNT },
  social: { ...OUTPUT, ...JSON_ONLY, "--limit": COUNT, "--reply-to": "text", "--no-comments": "switch", "--live": "switch" },
  audit: { ...MODE, ...OUTPUT, ...JSON_ONLY, "--name": "text" },
  intel: {
    ...OUTPUT,
    ...JSON_ONLY,
    "--site": "text",
    "--niche": "text",
    "--loc": "text",
    "--limit": COUNT,
    "--locale": ["pt", "en"],
    "--name": "text",
  },
  gtm: {
    ...MODE,
    ...JSON_ONLY,
    "--niche": "text",
    "--loc": "text",
    "--limit": COUNT,
    "--offer": "text",
    "--locale": ["pt", "en", "auto"],
    "--out": "text",
  },
  antislop: { ...JSON_ONLY, "--file": "text", "--lang": ["pt", "en", "auto"] },
  intent: { ...JSON_ONLY, "--file": "text", "--vertical": "text", "--region": "text" },
  "social-lookup": { ...OUTPUT, ...JSON_ONLY },
  // `leaders` and `tiktok` check their own values: they answer with a status of their own.
  leaders: {
    ...OUTPUT,
    ...JSON_ONLY,
    "--country": "text",
    "--number": "text",
    "--cnpj": "text",
    "--postcode": "text",
    "--site": "text",
  },
  "intent-search": { ...OUTPUT, ...JSON_ONLY, "--subreddit": "text", "--limit": COUNT },
  watch: { ...OUTPUT, ...JSON_ONLY, "--platform": "text", "--limit": COUNT },
  tiktok: { ...OUTPUT, ...JSON_ONLY, "--limit": COUNT, "--region": "text", "--period": COUNT, "--kind": "text" },
  geo: {
    ...FORMAT,
    ...OUTPUT,
    "--config": "text",
    "--limit": COUNT,
    "--max-age": { min: 0, decimals: true },
    "--detail": "switch",
    "--no-fetch": "switch",
    "--js": "switch",
  },
  seo: {
    ...FORMAT,
    ...OUTPUT,
    ...URL_FILTERS,
    "--max-pages": COUNT,
    "--max-depth": { min: 0 },
    "--limit": COUNT,
    "--strategy": "text",
  },
  daemon: { ...JSON_ONLY, "--port": { min: 1, max: 65535 } },
};

/** An option, as opposed to text such as "- a list item" or "-5". */
const isOption = (arg: string) => /^--?[a-z]/i.test(arg);

function optionsOf(command: string): OptionTable {
  return { ...GLOBAL, ...(Object.hasOwn(COMMAND_OPTIONS, command) ? COMMAND_OPTIONS[command] : {}) };
}

function specOf(options: OptionTable, flag: string): OptionSpec | undefined {
  return Object.hasOwn(options, flag) ? options[flag] : undefined;
}

function valueError(flag: string, spec: Exclude<OptionSpec, "switch">, value: string): string | null {
  if (spec === "text") return null;
  if (Array.isArray(spec)) return spec.includes(value) ? null : `${flag} must be one of ${spec.join(", ")}; got "${value}"`;
  const { min, max = Infinity, decimals = false } = spec as { min: number; max?: number; decimals?: boolean };
  const n = Number(value);
  if ((decimals ? /^\d+(\.\d+)?$/ : /^\d+$/).test(value) && n >= min && n <= max) return null;
  const range = max === Infinity ? `${min} or more` : `between ${min} and ${max}`;
  return `${flag} must be a ${decimals ? "" : "whole "}number, ${range}; got "${value}"`;
}

/**
 * What is wrong with the options of `args` (command name first), or null.
 * An unknown command is left for the CLI to report.
 */
export function findOptionError(args: string[]): string | null {
  const command = args[0];
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) return null;
  const options = optionsOf(command);
  for (let i = 1; i < args.length; i++) {
    if (!isOption(args[i])) continue;
    const eq = args[i].indexOf("=");
    const flag = eq < 0 ? args[i] : args[i].slice(0, eq);
    const spec = specOf(options, flag);
    if (spec === undefined) return `unknown option ${flag} for '${command}'. Options: ${Object.keys(options).join(", ")}`;
    if (spec === "switch") {
      if (eq >= 0) return `${flag} takes no value`;
      continue;
    }
    const value = eq < 0 ? args[++i] : args[i].slice(eq + 1);
    // "--limit -5" reads better as a bad number than as a missing one.
    const missing = !value || (eq < 0 && value.startsWith("-") && (spec === "text" || isOption(value)));
    if (missing) return `${flag} needs a value${value ? ` (write ${flag}=<value> when it starts with "-")` : ""}`;
    const error = valueError(flag, spec, value);
    if (error) return error;
  }
  return null;
}

/** Arguments that are neither options nor option values, without the command name. */
export function getPositionalArgs(args: string[]): string[] {
  const options = optionsOf(args[0]);
  const positional: string[] = [];
  for (let i = 1; i < args.length; i++) {
    if (!isOption(args[i])) positional.push(args[i]);
    else if ((specOf(options, args[i]) ?? "switch") !== "switch") i++; // its value
  }
  return positional;
}

export function getOption(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1] && !args[i + 1].startsWith("-")) return args[i + 1];
    if (args[i].startsWith(`${flag}=`)) return args[i].slice(flag.length + 1);
  }
  return undefined;
}

/** A numeric option already checked by findOptionError. */
export function getNumber(args: string[], flag: string): number | undefined {
  const value = getOption(args, flag);
  return value === undefined ? undefined : Number(value);
}
