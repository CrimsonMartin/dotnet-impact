export interface ParsedArgs {
  command?: string;
  flags: Map<string, string | true>;
  /** Positional paths after the command (hook frameworks pass staged files this way). */
  files: string[];
  errors: string[];
}

const VALUE_FLAGS = new Set([
  "--base",
  "--parallel",
  "--format",
  "--stale-days",
  "--max-size-gb",
  "--timeout",
  "--wait-lock",
  "--idle-minutes",
]);
const BOOL_FLAGS = new Set([
  "--staged",
  "--refresh",
  "--if-missing",
  "--capture",
  "--ci",
  "--strict",
  "--dry-run",
  // impact serve (src/core/serve)
  "--daemon",
  "--no-daemon",
  "--detach",
  "--stop",
  "--status",
  "--warm-coverage",
  // run: keep the old no-map behaviour (no automatic map build)
  "--no-build-map",
]);

const COMMAND_FLAGS: Record<string, string[]> = {
  "build-map": ["--refresh", "--parallel", "--if-missing", "--capture"],
  affected: ["--base", "--staged", "--format"],
  run: [
    "--base",
    "--staged",
    "--ci",
    "--strict",
    "--format",
    "--timeout",
    "--wait-lock",
    "--daemon",
    "--no-daemon",
    "--no-build-map",
  ],
  serve: ["--idle-minutes", "--detach", "--stop", "--status", "--warm-coverage"],
  status: [],
  doctor: ["--format"],
  // `impact cache <status|prune|clear>`: the subcommand arrives as a positional.
  cache: ["--dry-run", "--stale-days", "--max-size-gb"],
};
const FILE_COMMANDS = new Set(["affected", "run", "cache"]);

/** Output formats `affected` can emit; "lines" is the default line-per-item form. */
export const AFFECTED_FORMATS = ["lines", "json"] as const;
/** Output formats of `run` and `doctor`; "text" is the default human form. */
export const REPORT_FORMATS = ["text", "json"] as const;

/** Per-command validation: a flag the command ignores is an error, not a no-op. */
export function validateCommandArgs(p: ParsedArgs): string[] {
  const errors: string[] = [];
  const allowed = p.command !== undefined ? COMMAND_FLAGS[p.command] : undefined;
  if (!allowed) return errors; // unknown command: usage handles it
  for (const f of p.flags.keys()) {
    if (!allowed.includes(f)) errors.push(`${f} is not valid for ${p.command}`);
  }
  if (p.files.length > 0 && !FILE_COMMANDS.has(p.command!)) {
    errors.push(`${p.command} does not take file arguments`);
  }
  const format = p.flags.get("--format");
  const formats: readonly string[] = p.command === "affected" ? AFFECTED_FORMATS : REPORT_FORMATS;
  if (typeof format === "string" && !formats.includes(format)) {
    errors.push(`--format ${format} is not valid (expected: ${formats.join(", ")})`);
  }
  // A typo'd count must not silently fall back to the default width.
  const parallel = p.flags.get("--parallel");
  if (typeof parallel === "string" && !/^[1-9]\d*$/.test(parallel)) {
    errors.push(`--parallel ${parallel} is not valid (expected: a positive integer)`);
  }
  const timeout = p.flags.get("--timeout");
  if (typeof timeout === "string" && !(secondsValue(timeout) > 0)) {
    errors.push(`--timeout ${timeout} is not valid (expected: seconds, greater than 0)`);
  }
  const waitLock = p.flags.get("--wait-lock");
  if (typeof waitLock === "string" && !(secondsValue(waitLock) >= 0)) {
    errors.push(`--wait-lock ${waitLock} is not valid (expected: seconds, 0 or more)`);
  }
  const idle = p.flags.get("--idle-minutes");
  if (typeof idle === "string" && !/^\d+$/.test(idle)) {
    errors.push(`--idle-minutes ${idle} is not valid (expected: a whole number of minutes, 0 = never)`);
  }
  if (p.flags.has("--daemon") && p.flags.has("--no-daemon")) {
    errors.push("--daemon and --no-daemon are mutually exclusive");
  }
  return errors;
}

/** A plain decimal number of seconds ("30", "0.5"); NaN for anything else. */
export function secondsValue(s: string): number {
  return /^\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
}

/**
 * Split argv into command, flags, and positional file paths. Value-taking
 * flags consume exactly the next token; anything else that isn't a flag is a
 * positional path, so `impact run a.cs --staged` can be rejected explicitly
 * instead of misread. `--` ends flag parsing: every later token is a path
 * (a file whose name starts with `--`).
 */
export function parseCliArgs(argv: string[]): ParsedArgs {
  const flags = new Map<string, string | true>();
  const files: string[] = [];
  const errors: string[] = [];
  let command: string | undefined;
  let pathsOnly = false;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!pathsOnly && tok === "--") {
      pathsOnly = true;
    } else if (!pathsOnly && tok.startsWith("--")) {
      if (VALUE_FLAGS.has(tok)) {
        const val = argv[i + 1];
        if (val === undefined || val.startsWith("--")) errors.push(`${tok} requires a value`);
        else {
          flags.set(tok, val);
          i++;
        }
      } else if (BOOL_FLAGS.has(tok)) {
        flags.set(tok, true);
      } else {
        errors.push(`unknown flag: ${tok}`);
      }
    } else if (command === undefined && !pathsOnly) {
      command = tok;
    } else {
      files.push(tok);
    }
  }
  return { command, flags, files, errors };
}
