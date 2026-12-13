import * as assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { parseCliArgs } from "../core/cliArgs";
import { planRun } from "../core/cliRun";
import { collectDoctor, renderDoctor } from "../core/doctor";
import { acquireShadowLock, ForeignShadowWatch } from "../core/lock";
import { Runner } from "../core/runner";
import { ServeDaemon } from "../core/serve/daemon";
import { readServeInfo } from "../core/serve/protocol";
import { executeRunServed } from "../core/serve/serveCli";
import { cacheDirFor, locateDotnet } from "../core/util";

/**
 * impact serve follow-ups: `run --daemon` starts no daemon for a run that
 * is decided before the shadow lock; the foreign-holder watch the extension
 * now consults before each run; `impact doctor` reporting the daemon.
 */

function gitRepo(withMap: boolean): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "impact-serve-fu-")));
  fs.mkdirSync(path.join(root, "src", "Lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "T"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "Lib", "Lib.csproj"), `<Project Sdk="Microsoft.NET.Sdk"></Project>`);
  fs.writeFileSync(path.join(root, "src", "Lib", "A.cs"), "namespace Lib; public class A {}");
  fs.writeFileSync(path.join(root, "README.txt"), "docs");
  fs.writeFileSync(
    path.join(root, "tests", "T", "T.csproj"),
    `<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="2.9.0" />` +
      `<ProjectReference Include="../../src/Lib/Lib.csproj" /></ItemGroup></Project>`
  );
  fs.writeFileSync(path.join(root, "tests", "T", "ATests.cs"), "namespace Lib.Tests; public class ATests {}");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
    });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "init");
  if (withMap) {
    fs.mkdirSync(cacheDirFor(root), { recursive: true });
    fs.writeFileSync(
      path.join(cacheDirFor(root), "impact-map.json"),
      JSON.stringify({
        version: 1,
        entries: {
          "Lib.Tests.ATests": { csproj: "tests/T/T.csproj", files: ["src/Lib/A.cs"], source: "coverage", updatedAt: new Date().toISOString() },
        },
      })
    );
  }
  return root;
}

function cleanup(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(cacheDirFor(root), { recursive: true, force: true });
}

const daemonArgs = parseCliArgs(["run", "--daemon"]);

test("run --daemon starts no daemon for a run decided before the lock (no map, nothing affected)", async () => {
  const noMap = gitRepo(false);
  const mapped = gitRepo(true);
  try {
    const a = await executeRunServed(daemonArgs, new Runner(noMap), { files: ["src/Lib/A.cs"], cwd: noMap });
    assert.equal(a.reason, "no-map");
    assert.equal(readServeInfo(noMap), null, "no daemon for a repo without a map");

    const b = await executeRunServed(daemonArgs, new Runner(mapped), { files: ["README.txt"], cwd: mapped });
    assert.equal(b.status, "nothing-affected");
    assert.equal(readServeInfo(mapped), null, "no daemon when nothing is affected");

    // The env switch behaves the same.
    process.env.IMPACT_DAEMON = "1";
    try {
      const c = await executeRunServed(parseCliArgs(["run"]), new Runner(noMap), { files: [], cwd: noMap });
      assert.equal(c.status === "nothing-affected" || c.reason === "no-map", true);
      assert.equal(readServeInfo(noMap), null);
    } finally {
      delete process.env.IMPACT_DAEMON;
    }
    assert.equal(fs.existsSync(path.join(cacheDirFor(mapped), "serve.log")), false, "nothing was spawned");
  } finally {
    cleanup(noMap);
    cleanup(mapped);
  }
});

test("planRun: decided before the lock vs needs the shadow (what --daemon starts a daemon for)", async () => {
  const root = gitRepo(true);
  try {
    const progress: string[] = [];
    const none = await planRun(new Runner(root), { files: ["README.txt", "/elsewhere/x.cs"], cwd: root, onProgress: (l) => progress.push(l) });
    assert.equal(none.kind, "decided");
    assert.match(progress.join("\n"), /outside the repository/);
    const p = await planRun(new Runner(root), { files: ["src/Lib/A.cs"], cwd: root });
    if (locateDotnet()) {
      assert.equal(p.kind, "needs-shadow");
      if (p.kind === "needs-shadow") assert.deepEqual(p.affected.classes, ["Lib.Tests.ATests"]);
    } else {
      assert.equal(p.kind === "decided" && p.report.reason, "dotnet-missing");
    }
  } finally {
    cleanup(root);
  }
});

test("ForeignShadowWatch: own consecutive acquisitions are fine, another holder in between is reported once", async () => {
  const root = gitRepo(false);
  try {
    const take = async () => (await acquireShadowLock(root, 0))!();
    await take(); // this process's baseline
    const watch = new ForeignShadowWatch(root);
    await take();
    await take();
    assert.equal(watch.check(), null, "only our own acquisitions");
    // Another process held the lock: it left its own stamp behind.
    fs.writeFileSync(path.join(cacheDirFor(root), "shadow.lock.last"), "424242:otherprocess");
    await take();
    assert.match(watch.check() ?? "", /another process \(pid 424242\) held the shadow lock/);
    assert.equal(watch.check(), null, "reported once");
    await take();
    assert.equal(watch.check(), null);
    // A holder that left no stamp at all (removed file) counts too.
    fs.rmSync(path.join(cacheDirFor(root), "shadow.lock.last"));
    await take();
    assert.match(watch.check() ?? "", /another process \(unknown\)/);
  } finally {
    cleanup(root);
  }
});

test("doctor reports the daemon: none, then running with pid, runs and memory", async () => {
  const root = gitRepo(false);
  try {
    const before = await collectDoctor(root, root);
    assert.equal(before.daemon.state, "none");
    assert.match(renderDoctor(before), /daemon: +not running/);
    const d = new ServeDaemon(root, { idleMinutes: 15, residents: false, embedded: true, log: () => undefined });
    await d.start();
    try {
      const r = await collectDoctor(root, root);
      assert.equal(r.daemon.state, "running");
      assert.equal(r.daemon.pid, process.pid);
      assert.equal(r.daemon.runs, 0);
      assert.equal(r.daemon.idleMinutes, 15);
      assert.ok((r.daemon.memoryBytes ?? 0) > 0);
      assert.ok((r.daemon.processes ?? 0) >= 1);
      assert.match(renderDoctor(r), new RegExp(`daemon: +running, pid ${process.pid}, up \\d+s, 0 run\\(s\\) served, \\d+ MB`));
    } finally {
      await d.shutdown("test");
    }
  } finally {
    cleanup(root);
  }
});
