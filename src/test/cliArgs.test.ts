import * as assert from "node:assert/strict";
import { test } from "node:test";
import { parseCliArgs, validateCommandArgs } from "../core/cliArgs";

test("parseCliArgs: command, flags, and positional files separate cleanly", () => {
  const p = parseCliArgs(["run", "src/A.cs", "--base", "origin/main", "src/B.cs", "--staged"]);
  assert.equal(p.command, "run");
  assert.deepEqual(p.files, ["src/A.cs", "src/B.cs"]);
  assert.equal(p.flags.get("--base"), "origin/main");
  assert.equal(p.flags.get("--staged"), true);
  assert.deepEqual(p.errors, []);
});

test("parseCliArgs: value flags never swallow a following flag", () => {
  const p = parseCliArgs(["affected", "--base", "--staged"]);
  assert.deepEqual(p.errors, ["--base requires a value"]);
  // --staged was not consumed as --base's value.
  assert.equal(p.flags.get("--staged"), true);
});

test("parseCliArgs: unknown flags are errors, not silently ignored", () => {
  const p = parseCliArgs(["run", "--jsno"]);
  assert.deepEqual(p.errors, ["unknown flag: --jsno"]);
});

test("parseCliArgs: no command", () => {
  const p = parseCliArgs([]);
  assert.equal(p.command, undefined);
  assert.deepEqual(p.files, []);
});

test("validateCommandArgs: flags and files are rejected per command", () => {
  // --parallel belongs to build-map only; run must not accept-and-ignore it.
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--parallel", "4"])), [
    "--parallel is not valid for run",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["build-map", "--staged"])), [
    "--staged is not valid for build-map",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["status", "a.cs"])), [
    "status does not take file arguments",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "a.cs", "--staged"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["build-map", "--refresh", "--parallel", "4"])), []);
});

test("CI flags (#24): parsed, scoped to their commands, composable", () => {
  // --ci is run-only, --if-missing is build-map-only.
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--ci", "--base", "origin/main"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["build-map", "--if-missing"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--format", "json"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--ci"])), [
    "--ci is not valid for affected",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--if-missing"])), [
    "--if-missing is not valid for run",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["status", "--format", "json"])), [
    "--format is not valid for status",
  ]);
});

test("agent-contract flags: --strict/--timeout/--wait-lock on run, --format per command", () => {
  assert.deepEqual(
    validateCommandArgs(
      parseCliArgs(["run", "--strict", "--format", "json", "--timeout", "90", "--wait-lock", "0", "a.cs"])
    ),
    []
  );
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--timeout", "0.5", "--wait-lock", "2.5"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["doctor", "--format", "json"])), []);
  // run and doctor speak text|json; affected keeps lines|json.
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--format", "lines"])), [
    "--format lines is not valid (expected: text, json)",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--format", "text"])), [
    "--format text is not valid (expected: lines, json)",
  ]);
  for (const bad of ["0", "abc", "1e3", "-5", ""]) {
    assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--timeout", bad])), [
      `--timeout ${bad} is not valid (expected: seconds, greater than 0)`,
    ]);
  }
  assert.deepEqual(validateCommandArgs(parseCliArgs(["run", "--wait-lock", "soon"])), [
    "--wait-lock soon is not valid (expected: seconds, 0 or more)",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--strict"])), [
    "--strict is not valid for affected",
  ]);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--timeout", "5"])), [
    "--timeout is not valid for affected",
  ]);
});

test("-- ends flag parsing: later tokens are paths even when they look like flags", () => {
  const p = parseCliArgs(["run", "--strict", "--", "--weird.cs", "b.cs"]);
  assert.deepEqual(p.errors, []);
  assert.deepEqual(p.files, ["--weird.cs", "b.cs"]);
  assert.equal(p.flags.get("--strict"), true);
});

test("--format values are validated, not passed through blind (#24)", () => {
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--format", "lines"])), []);
  assert.deepEqual(validateCommandArgs(parseCliArgs(["affected", "--format", "yaml"])), [
    "--format yaml is not valid (expected: lines, json)",
  ]);
  // Value-flag discipline holds: --format never swallows a following flag.
  const p = parseCliArgs(["affected", "--format", "--staged"]);
  assert.deepEqual(p.errors, ["--format requires a value"]);
});

test("--parallel values are validated: positive integers only, never silently ignored", () => {
  assert.deepEqual(validateCommandArgs(parseCliArgs(["build-map", "--parallel", "4"])), []);
  for (const bad of ["abc", "0", "-2", "4.5"]) {
    assert.deepEqual(validateCommandArgs(parseCliArgs(["build-map", "--parallel", bad])), [
      `--parallel ${bad} is not valid (expected: a positive integer)`,
    ]);
  }
});
