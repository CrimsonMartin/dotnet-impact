#!/usr/bin/env node
// Render Claude Code's `--output-format stream-json --verbose --include-hook-events`
// event stream (stdin) as a compact, readable transcript for the demo clip.
//
// Everything printed comes from the stream: the tool calls the model made,
// the diff Claude Code reports for each edit, the PostToolUse hook output as
// Claude Code received it (that is what the model reads), and the model's
// text. Long lines are wrapped or cut with "…" to fit the clip width; nothing
// is invented. Thinking blocks, Read results (the file
// contents), rate-limit and init events are not shown.
//
// usage: claude -p ... --output-format stream-json --verbose --include-hook-events \
//          | node render-claude-stream.mjs [--cwd <dir>] [--cols <n>] [--hold <s>] [--raw <file>]
//   --hold <s>    after a hook result, wait this long before showing the next
//                 event (reading time in the clip; default 2.5)
//   --raw <file>  also append every input line to <file> (for debugging)
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const cwd = opt("--cwd", process.cwd());
const cols = Number(opt("--cols", process.stdout.columns || 96));
const rawFile = opt("--raw", undefined);
const hold = Number(opt("--hold", 2.5));

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  bRed: "\x1b[91m",
  bGreen: "\x1b[92m",
  delBg: "\x1b[48;5;52m",
  addBg: "\x1b[48;5;22m",
};

const out = (s = "") => process.stdout.write(s + "\n");
const rel = (p) => (p && path.isAbsolute(p) ? path.relative(cwd, p) || "." : p ?? "");
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

/** Word-wrap `text` to the clip width; continuation lines get `indent`. */
function wrap(text, firstPrefix, indent) {
  const lines = [];
  let prefix = firstPrefix;
  for (const para of String(text).split("\n")) {
    let line = "";
    for (const word of para.split(/(\s+)/)) {
      if (!word) continue;
      if (visible(line + word) <= cols - visible(prefix)) {
        line += word;
        continue;
      }
      if (line.trim()) {
        lines.push(prefix + line.trimEnd());
        prefix = indent;
      }
      line = word.trimStart();
      while (line.length > cols - visible(prefix)) {
        const w = cols - visible(prefix);
        lines.push(prefix + line.slice(0, w));
        prefix = indent;
        line = line.slice(w);
      }
    }
    lines.push(prefix + line.trimEnd());
    prefix = indent;
  }
  return lines;
}
const visible = (s) => s.replace(/\x1b\[[0-9;]*m/g, "").length;

const toolUses = new Map(); // tool_use_id -> {name, input}
let pendingHooks = []; // hook outputs that arrived before their tool_result

function toolHeader(name, input) {
  const label = { Edit: "Edit", MultiEdit: "Edit", Write: "Write", Read: "Read", Bash: "Bash" }[name] ?? name;
  let arg = "";
  if (input?.file_path) arg = rel(input.file_path);
  else if (input?.command) arg = input.command;
  else if (input?.pattern) arg = input.pattern;
  out(`${C.bold}${C.cyan}●${C.reset} ${C.bold}${label}${C.reset}${C.dim}(${C.reset}${cut(arg, cols - label.length - 5)}${C.dim})${C.reset}`);
}

function printPatch(patch) {
  // Only the changed lines (no context) to keep the clip short.
  const changed = [];
  for (const hunk of patch) {
    for (const l of hunk.lines) {
      if (l[0] === "-" || l[0] === "+") changed.push({ tag: l[0], text: l.slice(1) });
    }
  }
  if (changed.length === 0) return;
  const common = Math.min(...changed.map((c) => (c.text.match(/^ */) ?? [""])[0].length));
  for (const c of changed) {
    const bg = c.tag === "-" ? C.delBg : C.addBg;
    const fg = "\x1b[97m";
    const body = `${c.tag} ${c.text.slice(common)}`;
    out(`  ${C.dim}│${C.reset} ${bg}${fg}${cut(body, cols - 4).padEnd(cols - 4)}${C.reset}`);
  }
}

function printHook(h) {
  let parsed;
  try {
    parsed = JSON.parse(h.output ?? h.stdout ?? "");
  } catch {
    parsed = undefined;
  }
  const name = h.hook_name ?? "hook";
  if (parsed?.decision === "block") {
    out(`  ${C.dim}└${C.reset} ${C.bold}${C.bRed}✗ ${name} hook blocked:${C.reset}`);
    for (const l of wrap(parsed.reason, "    ", "      ")) out(`${C.red}${l}${C.reset}`);
  } else if (parsed?.hookSpecificOutput?.additionalContext) {
    out(`  ${C.dim}└${C.reset} ${C.bold}${C.bGreen}✓ ${name} hook:${C.reset}`);
    for (const l of wrap(parsed.hookSpecificOutput.additionalContext, "    ", "      ")) out(`${C.green}${l}${C.reset}`);
  } else if ((h.output ?? "").trim() === "") {
    out(`  ${C.dim}└ ${name} hook: no affected tests${C.reset}`);
  } else {
    for (const l of wrap(h.output, `  ${C.dim}└ ${name} hook:${C.reset} `, "      ")) out(l);
  }
}

let holdNext = false; // set after a hook result: pause before the next event
function flushHooks() {
  for (const h of pendingHooks) printHook(h);
  if (pendingHooks.length) holdNext = true;
  pendingHooks = [];
}

function toolResult(block, event) {
  const use = toolUses.get(block.tool_use_id);
  const res = event.tool_use_result;
  if (use && (use.name === "Edit" || use.name === "MultiEdit" || use.name === "Write")) {
    if (res && typeof res === "object" && Array.isArray(res.structuredPatch)) printPatch(res.structuredPatch);
    else if (block.is_error) out(`  ${C.dim}└${C.reset} ${C.red}${cut(textOf(block.content), cols - 4)}${C.reset}`);
  } else if (use && use.name === "Bash") {
    const lines = wrap(textOf(block.content).trim(), `  ${C.dim}└${C.reset} `, "    ");
    const shown = lines.slice(0, 3);
    if (lines.length > 3) shown[2] = cut(shown[2], cols - 1).replace(/.$/, "…");
    const color = block.is_error ? C.red : C.white;
    for (const l of shown) out(`${color}${l}${C.reset}`);
  } else if (block.is_error) {
    out(`  ${C.dim}└${C.reset} ${C.red}${cut(textOf(block.content), cols - 4)}${C.reset}`);
  }
  flushHooks();
}

const textOf = (content) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((c) => (c.type === "text" ? c.text : "")).join("")
      : "";

function onEvent(e) {
  if (e.type === "assistant") {
    for (const block of e.message?.content ?? []) {
      if (block.type === "text" && block.text.trim()) {
        for (const l of wrap(block.text.trim(), `${C.bold}${C.white}●${C.reset} `, "  ")) out(l);
      } else if (block.type === "tool_use") {
        toolUses.set(block.id, { name: block.name, input: block.input });
        toolHeader(block.name, block.input);
      }
    }
  } else if (e.type === "user") {
    for (const block of e.message?.content ?? []) {
      if (block.type === "tool_result") toolResult(block, e);
    }
  } else if (e.type === "system" && e.subtype === "hook_response") {
    if (e.hook_event === "PostToolUse") pendingHooks.push(e);
  } else if (e.type === "result") {
    flushHooks();
    const secs = ((e.duration_ms ?? 0) / 1000).toFixed(0);
    // No trailing newline: the clip's last row is not left empty.
    process.stdout.write(`${C.dim}── done: ${e.num_turns ?? "?"} turns, ${secs} s${C.reset}`);
  }
}

// Events are handled in order; after a hook result the next event waits
// --hold seconds so the hook's message can be read in the clip. The agent is
// not slowed down (its output queues in the pipe meanwhile).
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (rawFile) fs.appendFileSync(rawFile, line + "\n");
  if (!line.trim()) continue;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    out(`${C.dim}${cut(line, cols)}${C.reset}`);
    continue;
  }
  if (holdNext && (e.type === "assistant" || e.type === "result")) {
    holdNext = false;
    await sleep(hold * 1000);
  }
  onEvent(e);
}
