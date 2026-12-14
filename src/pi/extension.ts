import * as path from "path";
import {
  findRepoRoot,
  PiImpactSession,
  repoLooksDotnet,
  resolveCli,
  spawnPiRun,
  stateFromEntries,
  statusLine,
} from "../core/piImpact";

/**
 * Impact for pi (https://pi.dev): runs the tests affected by the agent's
 * edits to .NET code, project and build files and tells the model when
 * they fail. See docs/agents.md, "pi".
 *
 * pi loads this file through jiti (`pi.extensions` in the dotnet-impact
 * package manifest). It imports nothing from pi: the few API members it
 * uses are typed structurally below, so the package needs no
 * peerDependencies and `npm install -g dotnet-impact` stays CLI-only.
 *
 * Events used (pi docs, extensions.md):
 *  - `tool_result`: after each tool call; records files the built-in
 *    `edit`/`write` tools changed. Cheap, never runs anything.
 *  - `turn_end`: after all tool calls of one assistant message, awaited
 *    before the next model request. One `impact run` per repository for the
 *    whole batch; a failure is returned as a `custom_message` entry (a
 *    user-role message the model reads in its next request).
 *  - `session_start`: registers the `impact_run` tool only in .NET repos,
 *    so other sessions pay no tool-definition tokens.
 * Plus the `/impact` command. IMPACT_PI=0 disables all of it.
 */

interface Ctx {
  cwd: string;
  hasUI: boolean;
  signal?: AbortSignal;
  sessionManager?: { getBranch(): unknown[] };
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
  };
}

interface TextContent {
  type: "text";
  text: string;
}

interface PiApi {
  on(event: "session_start", handler: (event: unknown, ctx: Ctx) => unknown): unknown;
  on(
    event: "tool_result",
    handler: (event: { toolName: string; input: Record<string, unknown>; isError: boolean }, ctx: Ctx) => unknown
  ): unknown;
  on(
    event: "turn_end",
    handler: (event: { outcome: "completed" | "aborted" | "error"; entries: unknown[] }, ctx: Ctx) => unknown
  ): unknown;
  registerCommand(name: string, options: { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }): void;
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    parameters: unknown;
    execute(
      toolCallId: string,
      params: { files?: string[] },
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: Ctx
    ): Promise<{ content: TextContent[]; details: unknown }>;
  }): void;
  sendMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean }
  ): void;
}

const CUSTOM_TYPE = "impact";
const STATUS_KEY = "impact";

export default function impactPiExtension(pi: PiApi): void {
  if (process.env.IMPACT_PI === "0") return;

  const session = new PiImpactSession({
    resolveCli: () => resolveCli({ siblingCli: path.join(__dirname, "..", "cli.js") }),
    runFor: spawnPiRun,
  });

  const status = (ctx: Ctx, text: string | undefined) => {
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, text);
  };

  pi.on("tool_result", (event, ctx) => {
    session.onToolResult(event.toolName, event.input, event.isError, ctx.cwd);
  });

  pi.on("turn_end", async (event, ctx) => {
    // An aborted or failed turn keeps its files for the next turn end.
    if (event.outcome !== "completed" || !session.hasPending()) return;
    status(ctx, "impact: running affected tests…");
    const out = await session.onTurnEnd(ctx.cwd, ctx.signal);
    status(ctx, out.status);
    if (out.notice && ctx.hasUI) ctx.ui.notify(out.notice, "warning");
    if (!out.message) return;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: CUSTOM_TYPE, content: out.message, display: true, details: { state: session.snapshot() } },
      ],
      // Failures must reach the model even if this turn would otherwise
      // have been the last one; pi makes no extra request when tool results
      // already cause the next one.
      ...(out.failing ? { continue: true } : {}),
    };
  });

  const explicit = async (ctx: Ctx, files: string[], signal?: AbortSignal) => {
    const abs = files.map((f) => path.resolve(ctx.cwd, f.replace(/^@/, "")));
    const root = findRepoRoot(abs[0] ?? path.join(ctx.cwd, "x"));
    if (!root) return "impact: not inside a git repository.";
    status(ctx, "impact: running affected tests…");
    const res = await session.runExplicit(root, abs, ctx.cwd, signal);
    status(ctx, res.report ? statusLine(res.report) : undefined);
    return res.text;
  };

  pi.registerCommand("impact", {
    description: "Run the .NET tests affected by the working tree (or by the given files) with impact",
    handler: async (args, ctx) => {
      const files = args.split(/\s+/).filter(Boolean);
      const text = await explicit(ctx, files, ctx.signal);
      // Shown in the transcript and kept in the model's context, without
      // starting a turn.
      pi.sendMessage({ customType: CUSTOM_TYPE, content: text, display: true, details: { state: session.snapshot() } });
    },
  });

  pi.on("session_start", (_event, ctx) => {
    // A resumed or reloaded session continues where its last impact message left off.
    session.restore(stateFromEntries(ctx.sessionManager?.getBranch() ?? [], CUSTOM_TYPE));
    const root = findRepoRoot(path.join(ctx.cwd, "x"));
    if (!root || !repoLooksDotnet(root)) return;
    pi.registerTool({
      name: "impact_run",
      label: "Impact",
      description:
        "Run the .NET unit tests affected by changes, using impact's impact map. With no files: everything this " +
        "branch changed plus uncommitted edits. Reports failing tests (file:line, message) and build errors. " +
        "The first run in a checkout builds the impact map (minutes on a large solution).",
      promptSnippet: "Run the .NET tests affected by the current changes (before finishing C# work)",
      parameters: {
        type: "object",
        properties: {
          files: {
            type: "array",
            items: { type: "string" },
            description: "Changed files to select tests for; omit for the whole working-tree change set",
          },
        },
        additionalProperties: false,
      },
      async execute(_id, params, signal, _onUpdate, ctx) {
        const text = await explicit(ctx, params.files ?? [], signal);
        return { content: [{ type: "text", text }], details: {} };
      },
    });
  });
}
