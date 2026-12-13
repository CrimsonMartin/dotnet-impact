# dotnet-impact

The command-line half of [Impact](https://github.com/CrimsonMartin/dotnet-impact),
live unit testing for .NET: it works out which tests a change affects and runs
only those, in a shadow git worktree so your working tree is never built
over. Made for AI coding agents, git hooks and CI.

Requires the .NET SDK and git on PATH, and Node 18 or later.

```
npm install -g dotnet-impact      # installs `impact` (and `dotnet-impact`)
# or, without installing:
npx dotnet-impact status
pi install npm:dotnet-impact      # pi: the CLI plus an extension that tests each C# edit
```

```
impact build-map                  # build or refresh the impact map
impact affected [file ...]        # affected test classes (--format json)
impact run [file ...]             # run affected tests; exit 1 on failure
impact run --staged               # pre-commit mode (index only)
impact run --base <ref>           # everything the branch changed
impact init --claude-code         # set a repo up for hooks / agents (try --dry-run)
impact status
```

Exit codes: 0 passed or nothing affected, 1 tests or build failed,
2 usage, 3 not verified (no map, lock busy, timeout) under `--strict`.

Guides:
[AI agents](https://github.com/CrimsonMartin/dotnet-impact/blob/master/docs/agents.md) ·
[git hooks](https://github.com/CrimsonMartin/dotnet-impact/blob/master/docs/hooks.md) ·
[CI](https://github.com/CrimsonMartin/dotnet-impact/blob/master/docs/ci.md)

The VS Code extension (save a file, affected tests go green or red) is
`crimsonmartin.impact` on the Visual Studio Marketplace and Open VSX.
MIT licensed.
