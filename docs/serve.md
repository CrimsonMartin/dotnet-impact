# `impact serve`: warm CLI runs for agents

In VS Code a save comes back in a few hundred milliseconds because the
extension keeps processes alive between runs: warm vstest testhosts (and MTP
test apps), and a delta service that compiles a method-body edit to an
Edit-and-Continue delta and patches it into those testhosts. A plain
`impact run` has none of that: every call syncs the shadow, builds, and starts
`dotnet test`.

`impact serve` is a per-repo daemon that owns the same machinery for CLI
calls. While it runs, `impact run` hands its work to it and prints exactly
what it would have printed itself.

```
impact serve --detach             # start in the background, return when ready
impact run src/Billing/Invoice.cs # served by the daemon when one is running
impact serve --status             # pid, runs, last fast-path result, resident memory
impact serve --stop
impact serve [--idle-minutes N]   # foreground (logs to stderr); Ctrl-C stops it
```

Nothing starts a daemon unless you ask: `impact serve`, or
`impact run --daemon` (or `IMPACT_DAEMON=1`), which starts one detached when
none is running and the run needs one: a run decided before the shadow lock
(no impact map with the automatic map build off, or a repo with no .NET test
projects; nothing affected; no dotnet; no commits) runs in-process and starts
nothing, since a daemon would only sit idle. A run that builds a missing map
first ([cli.md](cli.md#first-run-in-a-checkout-the-automatic-map-build)) does
start one, and the map is built in the daemon. `--no-daemon` or `IMPACT_NO_DAEMON=1` makes a run ignore a
running daemon. `impact affected` never uses the daemon: it only reads the
map, which costs the same in either process.

## Measured

`impact run src/Core/Support.cs`, wall time of the whole CLI process, on the
scaffolded large fixture (`node bench/scaffold.mjs <dir> large`: ~1700
classes, 17 projects, 3 test projects; `node bench/cli.mjs --root <dir>`),
one workstation, .NET SDK 10.0.403:

| case | wall time |
|---|---|
| (a) no daemon (`--no-daemon`): minimal build + `dotnet test` | 2.7 s |
| (b) daemon, first request: build + session helper + 3 cold testhosts | 7.5 s |
| (c) daemon, method-body edit (median of 5, all fast-path hits) | 0.41 s |
| (d) daemon, rude edit (EnC refuses it): build path, hosts restarted | 3.5-4.1 s |

The first hot patch after a build also pays the delta service's warm-up
(~1.9 s); every one after it is (c). Of the 0.41 s, about 0.25 s is the
daemon's run, the rest the client's `node` start.

Resident memory after (c): 896 MB in 7 processes: the daemon (170 MB), the
delta service (240 MB), the session helper and vstest.console (170 MB) and
one testhost per test project (~105 MB each). It is all returned when the
daemon exits, by `--stop` or after 15 idle minutes.

## How it works

- **One daemon per repo cache dir** (`~/.impact/<repo>-<hash>`). It holds
  `serve.lock` (single instance) and advertises itself in `serve.json`
  (pid, endpoint, a random token, protocol version and build id; mode 0600).
- **Transport**: a unix domain socket in a 0700 directory
  (`<cacheDir>/serve/sock`, or a per-user 0700 dir under the temp dir when
  that path is too long), a named pipe on Windows. Every connection opens
  with a `hello` carrying the token from `serve.json`, so a process that
  cannot read your cache dir cannot drive the daemon.
- **Protocol**: one JSON object per line, versioned (`protocol: 1`). The
  client sends `run` with the same options `executeRun` takes; the daemon
  answers `queued`/`started`, `progress` lines, `heartbeat`s every 5 s, and
  `done` with the run report. The client prints progress lines with the
  report, except lines marked `live` (those of an automatic map build,
  which can take minutes), which it prints as they arrive. `status`, `stop` and `cancel` complete it.
- **The run is the CLI's run**: the daemon calls the same `executeRun`
  (src/core/cliRun.ts) on a fresh `Runner` per request, exactly the object an
  in-process run constructs (map, learned bindings and last failures read
  from disk), with the daemon's warm sessions, MTP sessions and hot patcher
  attached, wired as the extension's `activate` wires them. The client
  renders the returned report with the CLI's own code, so output, JSON and
  exit codes are those of an in-process run; only `summary.durationMs` and
  the diagnostic `fastPath` field differ.
- **One run at a time**, in arrival order. A client waiting behind another
  run waits at most its shadow-lock budget (`--wait-lock`, default 10 s),
  then runs in-process, where it meets the held lock like any other impact
  process would.

## Correctness: never a stale green

The client prints a result only when the daemon sent one. A refused
connection, another build of Impact, a daemon that dies mid-run or stops
sending heartbeats (60 s), or an internal error in the daemon all end the
same way: the client runs the command in-process. stdout is held back
until the daemon's report arrives, so a fallback never prints half a run.

Warm state is only valid while the daemon's testhosts run what the shadow
holds plus the deltas it pushed. The extension keeps that true with a file
watcher; the daemon checks on every request instead, while holding the
shadow lock, and drops all warm state (testhosts, delta service, baselines)
when any check fails, so the run takes the cold route (build whatever is
behind, start fresh hosts):

- **Another process used the shadow.** Every shadow-lock acquisition reads
  the stamp the previous holder left in `shadow.lock.last` and writes its
  own (src/core/lock.ts). The daemon's acquisitions must follow each other
  directly; a CLI run with `--no-daemon`, the VS Code extension or
  `build-map` in between breaks the chain.
- **Someone built without the stamp** (an older Impact): the build
  bookkeeping files (`own-stamps.json`, `binlogs.json`, `build-stamp.json`,
  `baseline-dlls.json`) must be exactly as the daemon left them.
- **HEAD moved** (commit, checkout, branch switch, rebase).
- **A run was cancelled or failed internally**: hosts may be mid-push.

Files changed between requests that the request does not name (another
editor, a formatter, `git stash pop`) are found by a source digest
(mtime:size of every project source, taken before the overlay sync) and
added to the files the fast path compiles, so a delta never leaves them
behind. They do not change which tests run: selection stays what the
in-process CLI selects for the request.

### Next to a VS Code window on the same repo

The daemon runs its own fleet of testhosts (registration dir
`hotpatch-hosts-serve`, its own pipe prefix and runsettings), so neither
process ever pushes a delta into the other's hosts. The two share the shadow
worktree, serialized by the shadow lock, and the daemon drops its warm state
whenever the extension had the shadow in between (see above). The extension
makes the same check before each test run: when the daemon, a CLI run or
`build-map` held the shadow lock since its previous run, it releases its
warm testhosts and hot-patch state, and that run builds.

## Lifecycle

- `--idle-minutes N` (default 15, 0 = never): exit after N minutes without a
  request.
- Exit (idle, `--stop`, SIGTERM/SIGINT/SIGHUP, repo deleted or moved, cache
  cleared) aborts the run in flight, closes the socket, removes `serve.json`,
  disposes the sessions, MTP apps, delta service and static helper, and then
  kills any descendant still alive after 3 s. Shared build servers that
  `dotnet build` leaves behind (MSBuild nodes, VBCSCompiler) are not the
  daemon's children and are left alone, as after any build.
- A client killed mid-run closes its connection; the daemon aborts that run
  and the shadow lock is released.
- A stale `serve.json` (dead pid) is removed by the next client. A live pid
  that does not answer is left alone (it may be a reused pid) and runs go
  in-process; `impact serve --stop` sends SIGTERM only when the pid's
  command line is an impact daemon.
- A daemon from another Impact build (an upgrade, a rebuilt checkout) is
  stopped by the first client that finds it; that client runs in-process.
- On a machine with only the .NET 11 SDK, the session helper uses a
  session-capable vstest.console restored from NuGet (vstestSession.ts);
  CI's `bench-smoke-sdk11` job runs the daemon checks there.

Log: `<cacheDir>/serve.log` (detached daemons; rotated at 5 MB).

## Limits

- One daemon per repo path. Worktrees of the same repo have separate caches
  and need their own daemon.
- `--warm-coverage` wires the warm coverage pipeline like the extension, but
  CLI runs do not refresh the map, so it stays idle; it is off by default.
- Windows: the token is the only guard on the named pipe, and `--status`
  reports only the daemon's own memory.
