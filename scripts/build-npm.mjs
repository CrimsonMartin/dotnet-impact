// Assembles the standalone npm package for the Impact CLI in dist/npm/.
//
// The repository's own package.json is the VS Code extension manifest: its
// `name` ("impact") is the extension id and the npm name "impact" belongs to
// an unrelated package, so the CLI is published from a separate manifest
// generated here. Nothing about the extension changes.
//
// Layout mirrors the repo so every `__dirname`-relative path in the compiled
// code resolves the same way it does in a checkout or the VSIX:
//
//   dist/npm/package.json        generated (name dotnet-impact, bins, deps)
//   dist/npm/out/**.js           compiled CLI + core, no tests/maps/extension
//   dist/npm/helper*/            helper project sources (built on first use)
//   dist/npm/out/pi/extension.js the pi extension (`pi install npm:dotnet-impact`)
//   dist/npm/README.md, LICENSE, THIRD-PARTY-NOTICES.md
//
// Usage:
//   node scripts/build-npm.mjs [--version <x.y.z>] [--out <dir>]
// Run `npm run compile` first (the npm script `build:npm` does both).
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const NPM_NAME = "dotnet-impact";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const outDir = path.resolve(arg("--out") ?? path.join(repo, "dist", "npm"));
const rootPkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
const version = (arg("--version") ?? rootPkg.version).replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`build-npm: invalid version "${version}"`);
  process.exit(2);
}

const compiled = path.join(repo, "out");
if (!fs.existsSync(path.join(compiled, "cli.js"))) {
  console.error("build-npm: out/cli.js missing; run `npm run compile` first");
  process.exit(1);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// --- compiled JS --------------------------------------------------------
// Everything under out/ except tests, source maps and the files that need
// the VS Code API (the extension host entry points). Copying the whole tree
// rather than only cli.js's require closure keeps files that are spawned by
// path (not required) available, e.g. a future daemon entry point.
const requiresVscode = (file) => /require\("vscode"\)/.test(fs.readFileSync(file, "utf8"));
const copied = [];
function copyCompiled(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const src = path.join(dir, entry.name);
    const rel = path.relative(compiled, src);
    if (entry.isDirectory()) {
      if (rel === "test") continue;
      copyCompiled(src);
    } else if (entry.name.endsWith(".js") && !requiresVscode(src)) {
      const dest = path.join(outDir, "out", rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      copied.push(rel);
    }
  }
}
copyCompiled(compiled);

// The require closure of the CLI must resolve inside the package: a local
// module that was skipped (say, it started importing vscode) fails here,
// not on a user's machine.
const deps = new Set(Object.keys(rootPkg.dependencies ?? {}));
const builtin = new Set((await import("node:module")).builtinModules);
function checkClosure(rel, seen = new Set()) {
  if (seen.has(rel)) return;
  seen.add(rel);
  const file = path.join(outDir, "out", rel);
  if (!fs.existsSync(file)) throw new Error(`build-npm: ${rel} is required by the CLI but not packaged`);
  const src = fs.readFileSync(file, "utf8");
  for (const m of src.matchAll(/require\("([^"]+)"\)/g)) {
    const spec = m[1];
    if (spec.startsWith(".")) {
      let target = path.normalize(path.join(path.dirname(rel), spec));
      if (!target.endsWith(".js")) target += ".js";
      checkClosure(target, seen);
    } else {
      const pkgName = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
      if (!builtin.has(spec.replace(/^node:/, "")) && !deps.has(pkgName)) {
        throw new Error(`build-npm: ${rel} requires "${spec}", which is not a dependency`);
      }
    }
  }
  return seen;
}
const closure = checkClosure("cli.js");
// The pi extension (src/pi/extension.ts), loaded by pi from the manifest's
// `pi.extensions`: same rule, and it must not need pi's own packages.
const PI_ENTRY = "pi/extension.js";
checkClosure(PI_ENTRY);

// --- helper sources ------------------------------------------------------
// Built locally with `dotnet build` on first use (into the cache dir), so
// only sources ship; never bin/obj.
const helpers = fs
  .readdirSync(repo, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^helper(-[a-z]+)?$/.test(e.name))
  .map((e) => e.name)
  .sort();
function copySources(src, dest) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === "bin" || entry.name === "obj") continue;
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copySources(s, d);
    else {
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(s, d);
    }
  }
}
for (const h of helpers) copySources(path.join(repo, h), path.join(outDir, h));

// Every helper source dir the packaged code resolves from its own location
// (path.join(__dirname, "..", "..", "helper-static"), or from the package
// root as the serve daemon does: path.join(pkg, "helper-deltas")) must exist
// at that location inside the package.
for (const rel of copied) {
  const src = fs.readFileSync(path.join(outDir, "out", rel), "utf8");
  for (const m of src.matchAll(/path\.join\((__dirname|pkg|\(0, [\w.]+\.packageRoot\)\(\)|packageRoot\(\)),((?:\s*"[^"]*",?)+)\)/g)) {
    const parts = [...m[2].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
    if (!parts.some((x) => /^helper/.test(x))) continue;
    const base = m[1] === "__dirname" ? path.join(outDir, "out", path.dirname(rel)) : outDir;
    const target = path.join(base, ...parts);
    if (!fs.existsSync(target)) throw new Error(`build-npm: ${rel} resolves ${path.relative(outDir, target)}, which is not packaged`);
  }
}

// --- docs ----------------------------------------------------------------
fs.copyFileSync(path.join(repo, "LICENSE"), path.join(outDir, "LICENSE"));
fs.copyFileSync(path.join(repo, "THIRD-PARTY-NOTICES.md"), path.join(outDir, "THIRD-PARTY-NOTICES.md"));
fs.copyFileSync(path.join(repo, "scripts", "npm", "README.md"), path.join(outDir, "README.md"));

// --- manifest -------------------------------------------------------------
const pkg = {
  name: NPM_NAME,
  version,
  description:
    "Affected-test selection and runs for .NET, from the command line: for AI coding agents, git hooks and CI. The CLI of the Impact VS Code extension.",
  license: rootPkg.license,
  author: "CrimsonMartin",
  homepage: "https://github.com/CrimsonMartin/dotnet-impact#readme",
  repository: rootPkg.repository,
  bugs: { url: "https://github.com/CrimsonMartin/dotnet-impact/issues" },
  keywords: ["dotnet", "csharp", "test impact analysis", "affected tests", "pre-commit", "ai agents", "claude code", "pi-package", "xunit", "nunit", "mstest"],
  bin: { impact: "out/cli.js", "dotnet-impact": "out/cli.js" },
  files: ["out/", ...helpers.map((h) => `${h}/`), "README.md", "LICENSE", "THIRD-PARTY-NOTICES.md"],
  engines: { node: rootPkg.engines?.node ?? ">=18" },
  dependencies: rootPkg.dependencies ?? {},
  // pi package manifest (pi docs, packages.md): `pi install npm:dotnet-impact`
  // loads this extension, which runs this package's own out/cli.js. It
  // imports nothing from pi, so no peerDependencies.
  pi: { extensions: [`./out/${PI_ENTRY}`] },
};
fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");

console.log(
  `build-npm: ${NPM_NAME}@${version} -> ${path.relative(repo, outDir) || outDir} ` +
    `(${copied.length} js files, cli closure ${closure.size}, helpers: ${helpers.join(", ")})`
);
