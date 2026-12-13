import { runHookCommand } from "./cliHook";
import { runInitCommand } from "./cliInit";

/**
 * Commands with their own argument grammar (`init --ci github` takes a
 * value where `run --ci` is a switch), dispatched before the shared parser
 * so cli.ts only needs one line for them.
 *
 *   impact init [--git-hook pre-commit|pre-push] [--lint-staged] [--pre-commit-config]
 *               [--claude-code] [--agents-md] [--ci github] [--dry-run] [--force]
 *   impact hook claude-code [--timeout <s>]        Claude Code PostToolUse hook (stdin JSON)
 */
export function extraCommand(argv: string[]): Promise<number> | undefined {
  if (argv[0] === "init") return runInitCommand(argv.slice(1));
  if (argv[0] === "hook") return runHookCommand(argv.slice(1));
  return undefined;
}
