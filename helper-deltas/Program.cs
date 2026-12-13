// Impact delta service.
//
// Resident process holding ONE Roslyn workspace reconstructed from complogs
// (Basic.CompilerLog), spanning every loaded project (#22). Edits are
// evaluated by Roslyn's own Edit-and-Continue engine (the one behind
// dotnet-watch hot reload) via the vendored ImpactHotReloadService facade:
// everything the runtime supports — method bodies, added methods/fields/
// types, lambdas, and with the solution-wide session cross-project changes —
// becomes deltas the extension pushes into live testhosts; rude edits are
// refused with their ENC diagnostic so the caller falls back to a real build.
//
// Protocol: JSON lines on stdin/stdout.
//   -> {"id":1,"cmd":"load","binlog":"/abs/x.complog","csproj":"/abs/Lib.csproj","dll":"/abs/Lib.dll",
//       "caps":["Baseline","AddMethodToExistingType",...]}   caps optional: live-host capability intersection
//   <- {"id":1,"type":"done","ok":true,"assembly":"Lib"}
//      Optional on load, for baselines persisted by an EARLIER session (the
//      cold first save, the opt-in warm start):
//       "verifySources":true      refuse unless every source the complog
//                                 embeds is byte-identical to the file on disk
//       "exempt":["/abs/Calc.cs"] files excused from that check (the ones
//                                 being saved: their difference IS the delta)
//       "defer":true              no EnC session restart per load; the first
//                                 delta starts one session for the whole set
//                                 (it may carry "caps" for that start)
//   -> {"id":2,"cmd":"delta","files":["/abs/Calc.cs","/abs/Consumer.cs"],
//       "apiGuardExempt":["/abs/Lib.csproj"]}
//      ("file":"/abs/Calc.cs" also accepted for a single edit; "csproj" accepted and ignored
//       for lookup — documents resolve across the whole loaded solution)
//   <- {"id":2,"type":"done","ok":true,
//       "updates":[{"assembly":"Lib","md":"<b64>","il":"<b64>","pdb":"<b64>"}, ...]}
//      or {"id":2,"type":"done","ok":false,"reason":"rude edit ENC0023: ..."}
//      A refusal caused by code that does not compile also carries the exact
//      Roslyn compiler errors (additive; absent on every other refusal):
//       "diagnostics":[{"id":"CS0103","severity":"error","message":"...",
//         "file":"/abs/Calc.cs","startLine":6,"startCol":19,"endLine":6,"endCol":24}]
//      Positions are 0-based (Roslyn LinePosition passed through); ENCxxxx
//      rude-edit diagnostics are deliberately excluded — rude edits are valid
//      C#, the build path succeeds and would immediately clear the squiggly.
//   -> {"id":3,"cmd":"reset"}   drop all state (after a real rebuild)
//   -> {"id":4,"cmd":"prime","caps":[...]}   start the session and compile the loaded
//      projects now, so the first delta is as quick as the ones after it
//
// Baselines chain across generations inside the EnC session. Loading a
// project REBUILDS the merged solution and RESTARTS the session, which
// re-reads baselines from disk — safe only while no delta has been committed
// this epoch. A load after a committed delta is therefore refused
// ("mid-epoch load"), and the caller takes the build path, which resets the
// epoch and reloads everything fresh.

using System.Collections.Immutable;
using System.Text;
using System.Text.Json;
using Basic.CompilerLog.Util;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.ExternalAccess.HotReload.Api;
using Microsoft.CodeAnalysis.Text;

var solution = new EncSolution();
var stdout = Console.Out;
void Emit(object payload) => stdout.WriteLine(JsonSerializer.Serialize(payload));

Emit(new { type = "ready" });
JitWarmup.Start();
string? line;
while ((line = Console.ReadLine()) != null)
{
    int id = 0;
    try
    {
        using var doc = JsonDocument.Parse(line);
        var root = doc.RootElement;
        id = root.TryGetProperty("id", out var idEl) ? idEl.GetInt32() : 0;
        switch (root.GetProperty("cmd").GetString())
        {
            case "shutdown":
                solution.Reset();
                return 0;
            case "reset":
                solution.Reset();
                Emit(new { id, type = "done", ok = true });
                break;
            case "prime":
            {
                // Pay the first emit's fixed costs (EnC session start, the
                // loaded projects' compilations) ahead of the first save.
                if (root.TryGetProperty("caps", out var pcEl) && pcEl.ValueKind == JsonValueKind.Array)
                    solution.CapsForDeferredStart(pcEl.EnumerateArray()
                        .Select(c => c.GetString())
                        .Where(c => !string.IsNullOrWhiteSpace(c))
                        .Select(c => c!)
                        .ToImmutableArray());
                var (primed, why) = solution.Prime();
                Emit(new { id, type = "done", ok = primed, reason = why });
                break;
            }
            case "snapshot":
            {
                // Freeze a binlog into a complog RIGHT AFTER a build: complogs
                // embed source text, so later edits to the files on disk can't
                // corrupt the baseline the way raw binlogs (path-only) would.
                var binlog = root.GetProperty("binlog").GetString()!;
                var complog = root.GetProperty("complog").GetString()!;
                // A loaded project's SolutionReader keeps its complog open
                // (it backs the solution's lazy text loaders), and FileShare
                // is enforced even intra-process — on Linux via advisory
                // locks — so converting over it would fail with a sharing
                // violation. The rebuild that produced this binlog stales
                // those baselines anyway: evict before rewriting.
                solution.EvictComplog(complog);
                // An up-to-date build skips the compiler entirely; its binlog
                // holds zero calls and converting it would replace a good
                // baseline with an empty one. Count first, convert only if real.
                int calls;
                using (var callReader = CompilerCallReaderUtil.Create(binlog, BasicAnalyzerKind.OnDisk))
                    calls = callReader.ReadAllCompilerCalls().Count;
                var warnings = 0;
                if (calls > 0)
                    warnings = CompilerLogUtil.ConvertBinaryLog(binlog, complog).Count;
                Emit(new { id, type = "done", ok = true, calls, warnings });
                break;
            }
            case "guard":
            {
                // Pure API-surface check (old source -> new source): the
                // unit-test surface for the cross-project safety valve.
                var oldText = root.GetProperty("old").GetString()!;
                var newText = root.GetProperty("new").GetString()!;
                var removed = ApiGuard.RemovedVisibleDeclaration(oldText, newText);
                var addedTest = removed == null ? ApiGuard.AddedTestMethod(oldText, newText) : null;
                if (removed != null) Emit(new { id, type = "done", ok = false, reason = $"api change: {removed}" });
                else if (addedTest != null) Emit(new { id, type = "done", ok = false, reason = $"new test method: {addedTest}" });
                else Emit(new { id, type = "done", ok = true });
                break;
            }
            case "load":
            {
                var binlog = root.GetProperty("binlog").GetString()!;
                var csproj = root.GetProperty("csproj").GetString()!;
                var dll = root.GetProperty("dll").GetString()!;
                // Optional live capability set (#11 P2): the intersection of
                // what the registered testhost runtimes report they can apply.
                // Absent → the safe modern-runtime default.
                ImmutableArray<string>? caps = null;
                if (root.TryGetProperty("caps", out var capsEl) && capsEl.ValueKind == JsonValueKind.Array)
                {
                    var list = capsEl.EnumerateArray()
                        .Select(c => c.GetString())
                        .Where(c => !string.IsNullOrWhiteSpace(c))
                        .Select(c => c!)
                        .ToImmutableArray();
                    if (list.Length > 0) caps = list;
                }
                var defer = root.TryGetProperty("defer", out var dfEl) && dfEl.ValueKind == JsonValueKind.True;
                HashSet<string>? exemptSources = null;
                if (root.TryGetProperty("verifySources", out var vsEl) && vsEl.ValueKind == JsonValueKind.True)
                {
                    exemptSources = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                    if (root.TryGetProperty("exempt", out var exEl) && exEl.ValueKind == JsonValueKind.Array)
                        foreach (var e in exEl.EnumerateArray())
                            if (e.GetString() is { } exemptPath)
                                exemptSources.Add(exemptPath);
                }
                var (ok, reason, assembly) = solution.Load(binlog, csproj, dll, caps, exemptSources, defer);
                if (ok) Emit(new { id, type = "done", ok = true, assembly });
                else Emit(new { id, type = "done", ok = false, reason });
                break;
            }
            case "delta":
            {
                // One save can touch several files across several projects
                // (#11 P3, #22): all of them enter a single solution-wide
                // emit so interdependent edits are analyzed together.
                var files = new List<string>();
                if (root.TryGetProperty("files", out var filesEl) && filesEl.ValueKind == JsonValueKind.Array)
                    files.AddRange(filesEl.EnumerateArray().Select(f => f.GetString()!).Where(f => f != null));
                else if (root.TryGetProperty("file", out var fileEl))
                    files.Add(fileEl.GetString()!);
                if (files.Count == 0)
                {
                    Emit(new { id, type = "done", ok = false, reason = "no files in delta request" });
                    break;
                }
                // Projects whose in-repo dependents are ALL in the session:
                // the engine sees the whole picture, so the cross-project
                // API-surface valve steps aside and the engine decides.
                var exempt = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                if (root.TryGetProperty("apiGuardExempt", out var exemptEl) && exemptEl.ValueKind == JsonValueKind.Array)
                    foreach (var e in exemptEl.EnumerateArray())
                        if (e.GetString() is { } s)
                            exempt.Add(s);

                // Deferred loads leave the session unstarted; the hosts that
                // exist by now say what they can apply.
                if (root.TryGetProperty("caps", out var dcEl) && dcEl.ValueKind == JsonValueKind.Array)
                    solution.CapsForDeferredStart(dcEl.EnumerateArray()
                        .Select(c => c.GetString())
                        .Where(c => !string.IsNullOrWhiteSpace(c))
                        .Select(c => c!)
                        .ToImmutableArray());

                var (updates, reason2, diags) = solution.DeltaAsync(files, exempt).GetAwaiter().GetResult();
                if (updates == null)
                {
                    if (diags is { Count: > 0 })
                        Emit(new
                        {
                            id,
                            type = "done",
                            ok = false,
                            reason = reason2,
                            diagnostics = diags
                                .Select(d => new
                                {
                                    id = d.Id,
                                    severity = d.Severity,
                                    message = d.Message,
                                    file = d.File,
                                    startLine = d.StartLine,
                                    startCol = d.StartCol,
                                    endLine = d.EndLine,
                                    endCol = d.EndCol,
                                })
                                .ToArray(),
                        });
                    else
                        Emit(new { id, type = "done", ok = false, reason = reason2 });
                }
                else
                {
                    var list = updates
                        .Select(u => new
                        {
                            assembly = u.Assembly,
                            md = Convert.ToBase64String(u.Md),
                            il = Convert.ToBase64String(u.Il),
                            pdb = Convert.ToBase64String(u.Pdb),
                        })
                        .ToArray();
                    Emit(new { id, type = "done", ok = true, updates = list });
                }
                break;
            }
            default:
                Emit(new { id, type = "done", ok = false, reason = "unknown cmd" });
                break;
        }
    }
    catch (Exception e)
    {
        Emit(new { id, type = "done", ok = false, reason = e.Message });
    }
}
solution.Reset();
return 0;

sealed record AssemblyUpdate(string Assembly, byte[] Md, byte[] Il, byte[] Pdb);

/// <summary>
/// One compiler error carried back to the extension on a refused delta so it
/// can show squigglies without waiting for the msbuild path. Positions are
/// 0-based (Roslyn LinePosition passed through); File is the span path as the
/// compilation saw it (a shadow-worktree path — the caller maps it back).
/// </summary>
sealed record DiagInfo(
    string Id, string Severity, string Message, string File,
    int StartLine, int StartCol, int EndLine, int EndCol);

/// <summary>
/// The merged EnC session: every loaded project lives in one AdhocWorkspace
/// solution with metadata references to sibling outputs rewired into
/// ProjectReferences, so a change in a library flows into its dependents'
/// compilations and one emit can span modules (#22).
/// </summary>
sealed class EncSolution
{
    /// <summary>
    /// Fallback CoreCLR (.NET 8+) hot-reload capabilities, used when no live
    /// host reported a set (cold preload before the first host registers).
    /// Live hosts report MetadataUpdater.GetCapabilities() through their
    /// registration files and the caller sends the intersection with "load";
    /// anything a host can't do beyond this guess would still be refused at
    /// ApplyUpdate, and that push failure already forces the build path.
    /// </summary>
    private static readonly ImmutableArray<string> DefaultCapabilities = ImmutableArray.Create(
        "Baseline",
        "AddMethodToExistingType",
        "AddStaticFieldToExistingType",
        "AddInstanceFieldToExistingType",
        "NewTypeDefinition",
        "ChangeCustomAttributes",
        "UpdateParameters",
        "GenericUpdateMethod",
        "GenericAddMethodToExistingType",
        "GenericAddFieldToExistingType");

    private sealed class LoadedProject : IDisposable
    {
        public required string Csproj;
        public required string ComplogPath;
        public required string Dll;
        public required string AssemblyName;
        /// <summary>Project skeleton from the complog; re-added on every session rebuild.</summary>
        public required ProjectInfo Info;
        /// <summary>Checksummed source texts keyed by build-time file path.</summary>
        public required Dictionary<string, SourceText> Texts;
        /// <summary>Backs the solution's lazy loaders; must outlive every session using Info.</summary>
        public required SolutionReader Reader;
        /// <summary>Loaded with the earlier-session proof (pdb pairing + references), not just the document check.</summary>
        public bool InputsVerified;
        /// <summary>File path -> document id, valid for the CURRENT session build.</summary>
        public Dictionary<string, DocumentId> Documents = new(StringComparer.OrdinalIgnoreCase);
        public void Dispose() => Reader.Dispose();
    }

    private readonly Dictionary<string, LoadedProject> _projects = new(StringComparer.OrdinalIgnoreCase);
    private AdhocWorkspace? _workspace;
    private ImpactHotReloadService? _service;
    private Solution? _current;
    private ImmutableArray<string> _caps = DefaultCapabilities;
    /// <summary>True once a delta has been committed this epoch: session restarts would
    /// re-read disk baselines the hosts have already moved past, so loads are refused.</summary>
    private bool _committed;

    /// <param name="verifyExempt">Non-null = the baseline was persisted by an earlier
    /// session: additionally require every embedded source to equal the file
    /// on disk, except the listed files (the ones being saved).</param>
    /// <param name="defer">Skip the per-load session restart; the first delta
    /// (or the next non-deferred load) starts one session for the whole set.</param>
    public (bool Ok, string Reason, string Assembly) Load(
        string complogPath, string csproj, string dll, ImmutableArray<string>? caps,
        HashSet<string>? verifyExempt = null, bool defer = false)
    {
        if (_committed)
            // Restarting the session now would re-baseline from disk while the
            // hosts run committed generations — the caller must rebuild
            // (which resets the epoch) instead.
            return (false, "mid-epoch load — rebuild needed", "");

        // Already in the session, verified, from the same complog + dll:
        // only the source check can have changed since.
        if (verifyExempt != null
            && _projects.TryGetValue(csproj, out var have)
            && have.InputsVerified
            && string.Equals(have.ComplogPath, complogPath, StringComparison.OrdinalIgnoreCase)
            && string.Equals(have.Dll, dll, StringComparison.OrdinalIgnoreCase))
        {
            var moved = ChangedSourceFile(have.Texts, verifyExempt);
            if (moved != null)
                return (false, $"baseline mismatch: {moved} on disk differs from the baseline source — rebuild needed", "");
            if (!defer && _service == null)
            {
                var (rebuilt, why) = RebuildSession();
                if (!rebuilt) return (false, why, "");
            }
            return (true, "", have.AssemblyName);
        }

        var reader = SolutionReader.Create(complogPath, BasicAnalyzerKind.OnDisk);
        ProjectInfo? info = null;
        foreach (var candidate in reader.ReadSolutionInfo().Projects)
        {
            if (string.Equals(candidate.FilePath, csproj, StringComparison.OrdinalIgnoreCase)
                || Path.GetFileName(candidate.FilePath ?? "") == Path.GetFileName(csproj))
            {
                info = candidate;
                break;
            }
        }
        if (info == null)
        {
            reader.Dispose();
            return (false, "project not found in binlog", "");
        }

        // The engine trusts a baseline document only when its text checksum
        // matches the PDB's. SolutionReader materializes texts from strings
        // with no encoding, so GetChecksum() is empty and every document reads
        // as out-of-sync (ENC1008 "stale project"). Rebuild each text from the
        // complog tree's string WITH its encoding + checksum algorithm.
        var texts = new Dictionary<string, SourceText>(StringComparer.OrdinalIgnoreCase);
        HashSet<Guid>? referenceMvids = null;
        HashSet<string>? defines = null;
        using (var callReader = CompilerCallReaderUtil.Create(complogPath, BasicAnalyzerKind.OnDisk))
        {
            var data = callReader
                .ReadAllCompilationData()
                .FirstOrDefault(d =>
                    string.Equals(d.CompilerCall.ProjectFilePath, csproj, StringComparison.OrdinalIgnoreCase)
                    || Path.GetFileName(d.CompilerCall.ProjectFilePath ?? "") == Path.GetFileName(csproj));
            if (data != null)
            {
                foreach (var tree in data.Compilation.SyntaxTrees)
                {
                    if (string.IsNullOrEmpty(tree.FilePath)) continue;
                    var text = tree.GetText();
                    texts[tree.FilePath] = SourceText.From(
                        text.ToString(),
                        text.Encoding ?? tree.Encoding ?? new UTF8Encoding(encoderShouldEmitUTF8Identifier: false),
                        text.ChecksumAlgorithm);
                }
                if (verifyExempt != null)
                {
                    referenceMvids = ReferenceMvids(data.Compilation);
                    defines = new HashSet<string>(
                        data.Compilation.SyntaxTrees.FirstOrDefault()?.Options.PreprocessorSymbolNames
                            ?? Enumerable.Empty<string>(),
                        StringComparer.Ordinal);
                }
            }
        }

        // The dll may postdate the complog: any build that bypasses the
        // snapshot path (test discovery's solution build, a manual
        // dotnet build) rewrites outputs without refreshing the
        // baseline. The engine then treats every baseline document as
        // out-of-sync and reports each edit as "no changes" — the
        // caller would keep running the stale assembly GREEN. Compare
        // the complog texts' checksums against the PDB that shipped
        // with the dll and refuse the pair outright: the build path
        // rebuilds and re-snapshots, restoring a matched baseline.
        var stale = StaleBaselineFile(dll, texts);
        if (stale != null)
        {
            reader.Dispose();
            return (false, $"baseline mismatch: {stale} differs between the built pdb and the complog "
                + "— dll and complog come from different builds; rebuild needed", "");
        }

        // A baseline from an earlier session is only as good as the proof
        // that nothing moved since. Deltas are computed from the complog's
        // sources, so a file that differs on disk WITHOUT being part of the
        // save would be missing from every delta: the hosts would keep
        // running its old code, green. Compared by content, not mtime.
        if (verifyExempt != null)
        {
            // Same sources do not make the same assembly: the dll must also
            // have been compiled against the references the complog holds.
            // With the pdb's document hashes (above) that pins every input
            // of a deterministic build, i.e. the dll IS this baseline's.
            var foreign = ForeignBuild(dll, referenceMvids, defines);
            if (foreign != null)
            {
                reader.Dispose();
                return (false, $"baseline mismatch: {foreign} — rebuild needed", "");
            }
            var moved = ChangedSourceFile(texts, verifyExempt);
            if (moved != null)
            {
                reader.Dispose();
                return (false, $"baseline mismatch: {moved} on disk differs from the baseline source — rebuild needed", "");
            }
        }

        var loaded = new LoadedProject
        {
            Csproj = csproj,
            ComplogPath = complogPath,
            Dll = dll,
            // The hook routes deltas by simple assembly name; SolutionReader
            // carries the /out file name ("Lib.dll") here.
            AssemblyName = TrimDll(string.IsNullOrEmpty(info.AssemblyName)
                ? Path.GetFileNameWithoutExtension(csproj)
                : info.AssemblyName),
            Info = info,
            Texts = texts,
            Reader = reader,
            InputsVerified = verifyExempt != null,
        };
        if (caps.HasValue) _caps = caps.Value;
        if (_projects.TryGetValue(csproj, out var old)) old.Dispose();
        _projects[csproj] = loaded;

        if (defer)
        {
            // One session start for the whole batch instead of one per load
            // (every restart re-adds every project): DeltaAsync starts it
            // lazily, and a failure there lands on the build path.
            TearDownSession();
            return (true, "", loaded.AssemblyName);
        }

        var (ok, reason) = RebuildSession();
        if (!ok)
        {
            _projects.Remove(csproj);
            loaded.Dispose();
            RebuildSession(); // best effort back to the previous set
            return (false, reason, "");
        }
        return (true, "", loaded.AssemblyName);
    }

    /// <summary>Capability set for a session that deferred loads have not started yet.</summary>
    public void CapsForDeferredStart(ImmutableArray<string> caps)
    {
        if (_committed || caps.Length == 0 || caps.SequenceEqual(_caps)) return;
        _caps = caps;
        // A session primed before the hosts existed assumed the default set:
        // nothing is committed yet, so restart it with what they really report.
        if (_service != null) TearDownSession();
    }

    /// <summary>
    /// Start the session and build every loaded project's compilation — the
    /// fixed costs the first delta would otherwise pay (seconds on a real
    /// solution, against ~100 ms per delta afterwards). Emits nothing and
    /// commits nothing: the session is exactly what the first delta would
    /// have started lazily.
    /// </summary>
    public (bool Ok, string Reason) Prime()
    {
        if (_committed || _projects.Count == 0) return (true, "");
        if (_service == null)
        {
            var (ok, reason) = RebuildSession();
            if (!ok) return (false, reason);
        }
        if (_service == null || _current == null) return (true, "");
        try
        {
            foreach (var project in _current.Projects)
            {
                var compilation = project.GetCompilationAsync().GetAwaiter().GetResult();
                compilation?.GetDeclarationDiagnostics();
            }
            // An unchanged solution: walks the engine's own path with nothing to emit.
            _service.GetUpdatesAsync(
                _current,
                ImmutableDictionary<ProjectId, ImpactHotReloadService.RunningProjectInfo>.Empty,
                CancellationToken.None).GetAwaiter().GetResult();
            Discard();
            return (true, "");
        }
        catch (Exception e)
        {
            return (false, $"prime failed: {e.Message}");
        }
    }

    public async Task<(List<AssemblyUpdate>? Updates, string Reason, List<DiagInfo>? Diagnostics)> DeltaAsync(
        IReadOnlyList<string> files, HashSet<string> apiGuardExempt)
    {
        // A snapshot eviction tears the session down but keeps the surviving
        // projects; rebuild lazily so they stay hot-patchable (only ever at
        // gen 0 — eviction resets the committed flag).
        if (_service == null && _projects.Count > 0 && !_committed)
        {
            var (ok, reason) = RebuildSession();
            if (!ok) return (null, reason, null);
        }
        if (_service == null || _current == null) return (null, "not loaded", null);

        // All of a save's edits enter one emit (#11 P3, #22): per-file emits
        // would analyze each edit against a solution missing its siblings,
        // refusing interdependent edits the engine accepts together.
        var updated = _current;
        var semanticChange = false; // any file whose syntax differs beyond trivia
        foreach (var file in files)
        {
            var (owner, docId) = FindDocument(file);
            if (owner == null || docId == null) return (null, $"{Path.GetFileName(file)}: file not in compilation", null);

            var text = SourceText.From(File.ReadAllText(file), Encoding.UTF8);
            if (Environment.GetEnvironmentVariable("IMPACT_ENC_DEBUG") == "1")
            {
                var baseDoc = _current.GetDocument(docId)!;
                var baseText = (await baseDoc.GetTextAsync().ConfigureAwait(false)).ToString();
                Console.Error.WriteLine(
                    $"[enc-delta] req={file} doc={baseDoc.FilePath} readLen={text.Length} baseLen={baseText.Length} "
                    + $"readHash={text.ToString().GetHashCode():x8} baseHash={baseText.GetHashCode():x8} equal={baseText == text.ToString()}");
            }
            var oldText = (await _current.GetDocument(docId)!.GetTextAsync().ConfigureAwait(false)).ToString();

            // Cross-project safety valve. When the changed project's in-repo
            // dependents are NOT all in the session, the engine happily
            // models a changed public signature as "add new, keep old alive
            // in metadata" — absent dependents would keep calling the old
            // member and stay green even though the solution no longer
            // compiles. Exempt projects (all dependents loaded, computed by
            // the caller from the project graph) skip this and let the
            // engine decide — a genuine rude edit still refuses below.
            if (!apiGuardExempt.Contains(owner.Csproj))
            {
                var removed = ApiGuard.RemovedVisibleDeclaration(oldText, text.ToString());
                if (removed != null)
                    return (null, $"api change: {removed} removed or signature changed — dependents must rebuild", null);
            }

            // Tracked for the #28 backstop below: does any file change syntax
            // beyond trivia? A later "no changes to apply" for such an edit is
            // a silently out-of-sync baseline, never a benign no-op.
            semanticChange = semanticChange
                || !SyntaxFactory.AreEquivalent(
                    CSharpSyntaxTree.ParseText(oldText),
                    CSharpSyntaxTree.ParseText(text.ToString()),
                    topLevel: false);

            // A brand-new test method hot-patches cleanly but invisibly: the
            // test runner discovers tests from the assembly on disk (a fresh
            // testhost enumerates the un-patched dll), so the new [Fact]
            // would neither run nor appear in the tree. Never exempt.
            var addedTest = ApiGuard.AddedTestMethod(oldText, text.ToString());
            if (addedTest != null)
                return (null, $"new test method: {addedTest} — rebuilding so the test runner discovers it", null);

            updated = updated.WithDocumentText(docId, text);
        }

        var updates = await _service.GetUpdatesAsync(
            updated,
            ImmutableDictionary<ProjectId, ImpactHotReloadService.RunningProjectInfo>.Empty,
            CancellationToken.None).ConfigureAwait(false);

        if (updates.Status == ImpactHotReloadService.Status.NoChangesToApply)
        {
            // "No changes" with an ENC diagnostic is not a semantic no-op —
            // it's the engine refusing to see the document (out-of-sync
            // baseline, ENC1005/1008). Reporting it as benign would let the
            // caller keep running the stale assembly green; force the build
            // path instead. The reason must NOT start with "no-op".
            var enc = updates.PersistentDiagnostics
                .Concat(updates.TransientDiagnostics.SelectMany(t => t.diagnostics))
                .FirstOrDefault(d => d.Id.StartsWith("ENC", StringComparison.Ordinal));
            if (enc != null)
                return (null, $"stale baseline ({enc.Id}: {enc.GetMessage()}) — rebuild needed", null);
            // Backstop for silent skips: the engine reports out-of-sync
            // documents with NO diagnostic when the session runs with
            // reportDiagnostics off — "no changes" for an edit that DOES
            // change syntax beyond trivia is a stale baseline, not a no-op
            // (#28). Trivia-only saves keep their fast benign no-op.
            if (semanticChange)
                return (null, "stale baseline (engine ignored a semantic change — document out of sync with the baseline module) — rebuild needed", null);
            _current = updated;
            var diag = updates.PersistentDiagnostics.FirstOrDefault()
                ?? updates.TransientDiagnostics.SelectMany(t => t.diagnostics).FirstOrDefault();
            return (null,
                $"no-op (engine: no effective changes"
                + $"{(diag != null ? $"; {diag.Id}: {diag.GetMessage()}" : "")}"
                + $"; persistent={updates.PersistentDiagnostics.Length} transient={updates.TransientDiagnostics.Length} rebuild={updates.ProjectsToRebuild.Length})", null);
        }

        var rude = updates.TransientDiagnostics.SelectMany(t => t.diagnostics).FirstOrDefault();
        if (updates.Status == ImpactHotReloadService.Status.Blocked
            || !updates.ProjectsToRebuild.IsEmpty
            || !updates.ProjectsToRestart.IsEmpty
            || updates.ProjectUpdates.IsEmpty)
        {
            Discard();
            // Compiler errors travel back structured so the extension can show
            // squigglies in ~100ms instead of waiting for the msbuild path.
            // ENCxxxx rude-edit diagnostics are DELIBERATELY excluded: rude
            // edits are valid C#, the build path then succeeds and would
            // immediately clear the squiggly — surfacing them would flash red
            // on correct code.
            var compileErrors = updates.PersistentDiagnostics
                .Concat(updates.TransientDiagnostics.SelectMany(t => t.diagnostics))
                .Where(d => d.Severity == DiagnosticSeverity.Error
                    && !d.Id.StartsWith("ENC", StringComparison.Ordinal))
                .Select(ToDiagInfo)
                .Where(d => d.File.Length > 0)
                .ToList();
            var diags = compileErrors.Count > 0 ? compileErrors : null;
            if (rude != null)
                return (null, $"rude edit {rude.Id}: {rude.GetMessage()}", diags);
            var error = updates.PersistentDiagnostics.FirstOrDefault(d => d.Severity == DiagnosticSeverity.Error);
            return (null, error != null ? $"compile error: {error}" : "engine refused the update", diags);
        }

        var result = new List<AssemblyUpdate>();
        foreach (var u in updates.ProjectUpdates)
        {
            var name = _projects.Values.FirstOrDefault(p => ProjectIdOf(p) == u.ProjectId)?.AssemblyName
                ?? TrimDll(_current.GetProject(u.ProjectId)?.AssemblyName ?? "");
            if (string.IsNullOrEmpty(name))
            {
                Discard();
                return (null, "update for an unknown module — using build path", null);
            }
            result.Add(new AssemblyUpdate(
                name, u.MetadataDelta.ToArray(), u.ILDelta.ToArray(), u.PdbDelta.ToArray()));
        }
        _service.CommitUpdate();
        _current = updated;
        _committed = true;
        return (result, "", null);
    }

    /// <summary>Drop a project whose complog is about to be rewritten (post-rebuild snapshot).</summary>
    public void EvictComplog(string complog)
    {
        var stale = _projects
            .Where(p => string.Equals(p.Value.ComplogPath, complog, StringComparison.OrdinalIgnoreCase))
            .Select(p => p.Key)
            .ToList();
        if (stale.Count == 0) return;
        foreach (var key in stale)
        {
            _projects[key].Dispose();
            _projects.Remove(key);
        }
        // The rebuild that produced this snapshot stales the whole epoch; the
        // caller resets and reloads right after. Tear down now so the reader
        // handles are gone before the complog is rewritten.
        TearDownSession();
        _committed = false;
    }

    public void Reset()
    {
        foreach (var p in _projects.Values) p.Dispose();
        _projects.Clear();
        TearDownSession();
        _committed = false;
    }

    // ---- session assembly ----

    private (bool Ok, string Reason) RebuildSession()
    {
        TearDownSession();
        if (_projects.Count == 0) return (true, "");
        try
        {
            var workspace = ImpactEncWorkspace.Create();
            var merged = workspace.AddSolution(SolutionInfo.Create(
                SolutionId.CreateNewId(),
                VersionStamp.Create(),
                projects: _projects.Values.Select(p => p.Info).ToImmutableArray()));

            var byAssembly = new Dictionary<string, LoadedProject>(StringComparer.OrdinalIgnoreCase);
            foreach (var p in _projects.Values) byAssembly[p.AssemblyName] = p;

            foreach (var lp in _projects.Values)
            {
                var projectId = lp.Info.Id;
                // The EnC engine reads the baseline module from the project's
                // output path; the complog doesn't carry one, so point it at
                // the built dll.
                var project = merged.GetProject(projectId)!;
                merged = merged
                    .WithProjectOutputFilePath(projectId, lp.Dll)
                    .WithProjectCompilationOutputInfo(projectId, project.CompilationOutputInfo.WithAssemblyPath(lp.Dll))
                    // SolutionReader names the project after its /out file
                    // ("Lib.dll"). As a ProjectReference (below) that name
                    // becomes the assembly identity dependents compile
                    // against, and a delta for a dependent then carries an
                    // AssemblyRef to "Lib.dll" — which no host can resolve
                    // (FileNotFoundException in the patched method).
                    .WithProjectAssemblyName(projectId, lp.AssemblyName);

                // Checksummed texts (see Load) replace the reader's raw ones.
                foreach (var docu in merged.GetProject(projectId)!.Documents)
                    if (docu.FilePath != null && lp.Texts.TryGetValue(docu.FilePath, out var text))
                        merged = merged.WithDocumentText(docu.Id, text);

                // Reference rewiring — the heart of the solution-wide session:
                // the complog references sibling projects as built dlls, which
                // freezes them; swap each such metadata reference for a
                // ProjectReference so edits in the sibling flow into THIS
                // project's compilation and one emit can span both modules.
                foreach (var mref in merged.GetProject(projectId)!.MetadataReferences.ToList())
                {
                    if (mref is not PortableExecutableReference pe || pe.FilePath is null) continue;
                    var refName = Path.GetFileNameWithoutExtension(pe.FilePath);
                    if (!byAssembly.TryGetValue(refName, out var target) || target == lp) continue;
                    merged = merged
                        .RemoveMetadataReference(projectId, mref)
                        .AddProjectReference(projectId, new ProjectReference(target.Info.Id));
                }
            }

            var service = new ImpactHotReloadService(workspace.Services, _caps);
            service.StartSessionAsync(merged, CancellationToken.None).GetAwaiter().GetResult();

            foreach (var lp in _projects.Values)
            {
                lp.Documents = new Dictionary<string, DocumentId>(StringComparer.OrdinalIgnoreCase);
                foreach (var d in merged.GetProject(lp.Info.Id)!.Documents)
                    if (d.FilePath != null)
                        lp.Documents[d.FilePath] = d.Id;
            }

            _workspace = workspace;
            _service = service;
            _current = merged;
            return (true, "");
        }
        catch (Exception e)
        {
            TearDownSession();
            return (false, $"session rebuild failed: {e.Message}");
        }
    }

    private void TearDownSession()
    {
        try
        {
            _service?.EndSession();
        }
        catch
        {
            /* session never started or already ended */
        }
        _workspace?.Dispose();
        _service = null;
        _workspace = null;
        _current = null;
    }

    private static ProjectId ProjectIdOf(LoadedProject p) => p.Info.Id;

    /// <summary>
    /// Structured form of a compiler error for the JSON protocol. Roslyn's
    /// LinePosition is already 0-based — passed through unchanged; the span
    /// path is the compilation's view of the file (shadow worktree).
    /// </summary>
    private static DiagInfo ToDiagInfo(Diagnostic d)
    {
        var span = d.Location.GetLineSpan();
        return new DiagInfo(
            d.Id, "error", d.GetMessage(), span.Path ?? "",
            span.StartLinePosition.Line, span.StartLinePosition.Character,
            span.EndLinePosition.Line, span.EndLinePosition.Character);
    }

    private static string TrimDll(string assemblyName) =>
        assemblyName.EndsWith(".dll", StringComparison.OrdinalIgnoreCase)
            ? Path.GetFileNameWithoutExtension(assemblyName)
            : assemblyName;

    private (LoadedProject?, DocumentId?) FindDocument(string file)
    {
        foreach (var lp in _projects.Values)
            if (lp.Documents.TryGetValue(file, out var exact))
                return (lp, exact);
        var suffix = Path.DirectorySeparatorChar + Path.GetFileName(file);
        foreach (var lp in _projects.Values)
            foreach (var (path, docId) in lp.Documents)
                if (path.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
                    return (lp, docId);
        return (null, null);
    }

    private void Discard()
    {
        try
        {
            _service?.DiscardUpdate();
        }
        catch
        {
            // Nothing pending (e.g. Blocked before an emit): fine.
        }
    }

    /// <summary>Module version ids of everything a compilation references; null when any is unreadable.</summary>
    private static HashSet<Guid>? ReferenceMvids(Compilation compilation)
    {
        var mvids = new HashSet<Guid>();
        foreach (var reference in compilation.References)
        {
            try
            {
                if (reference is not PortableExecutableReference pe) return null;
                var module = pe.GetMetadata() switch
                {
                    AssemblyMetadata a => a.GetModules()[0],
                    ModuleMetadata m => m,
                    _ => null,
                };
                if (module == null) return null;
                var md = module.GetMetadataReader();
                mvids.Add(md.GetGuid(md.GetModuleDefinition().Mvid));
            }
            catch
            {
                return null;
            }
        }
        return mvids;
    }

    /// <summary>Portable-pdb custom debug information: the compilation's metadata references.</summary>
    private static readonly Guid MetadataReferenceInfoKind = new("7E4D4708-096E-4C5C-AEDA-CB10BA6A740D");

    /// <summary>Portable-pdb custom debug information: the compilation's options.</summary>
    private static readonly Guid CompilationOptionsKind = new("B5FEEC05-8CD0-4A83-96DA-466284BB4BD8");

    /// <summary>
    /// Why the dll cannot be the output of the complog's compilation, or null
    /// when it provably is one: the pdb next to it is the dll's own (debug
    /// directory id) and records exactly the reference set the complog holds
    /// (by module version id — a reference whose API changed has a new one)
    /// and the same preprocessor symbols.
    /// Anything unreadable or absent is a refusal: this check exists to
    /// PROVE, and the build path is always there.
    /// </summary>
    private static string? ForeignBuild(string dll, HashSet<Guid>? complogReferences, HashSet<string>? complogDefines)
    {
        try
        {
            if (complogReferences == null || complogDefines == null) return "the baseline's references are unreadable";
            var pdbPath = Path.ChangeExtension(dll, ".pdb");
            if (!File.Exists(pdbPath)) return $"{Path.GetFileName(dll)} has no pdb";
            using var pdbStream = File.OpenRead(pdbPath);
            using var provider = System.Reflection.Metadata.MetadataReaderProvider.FromPortablePdbStream(pdbStream);
            var pdb = provider.GetMetadataReader();

            using var pe = new System.Reflection.PortableExecutable.PEReader(File.OpenRead(dll));
            var paired = false;
            foreach (var entry in pe.ReadDebugDirectory())
            {
                if (entry.Type != System.Reflection.PortableExecutable.DebugDirectoryEntryType.CodeView) continue;
                var id = new System.Reflection.Metadata.BlobContentId(pdb.DebugMetadataHeader!.Id);
                paired = pe.ReadCodeViewDebugDirectoryData(entry).Guid == id.Guid;
            }
            if (!paired) return $"{Path.GetFileName(pdbPath)} is not the pdb of {Path.GetFileName(dll)}";

            var recorded = new HashSet<Guid>();
            var found = false;
            foreach (var handle in pdb.GetCustomDebugInformation(System.Reflection.Metadata.EntityHandle.ModuleDefinition))
            {
                var info = pdb.GetCustomDebugInformation(handle);
                if (pdb.GetGuid(info.Kind) != MetadataReferenceInfoKind) continue;
                found = true;
                // Per reference: name\0 aliases\0 flags(1) timestamp(4) size(4) mvid(16).
                var blob = pdb.GetBlobReader(info.Value);
                while (blob.RemainingBytes > 0)
                {
                    for (var s = 0; s < 2; s++)
                    {
                        var end = blob.IndexOf(0);
                        if (end < 0) return "unreadable reference record in the pdb";
                        blob.Offset += end + 1;
                    }
                    blob.Offset += 1 + 4 + 4;
                    recorded.Add(blob.ReadGuid());
                }
            }
            if (!found) return $"{Path.GetFileName(pdbPath)} records no compilation references";
            if (!recorded.SetEquals(complogReferences))
                return $"{Path.GetFileName(dll)} was compiled against different references than its baseline";

            // Same sources and references under different #defines are a
            // different program. The pdb's compilation options (key NUL value
            // NUL ...) carry the symbols the dll was compiled with.
            var builtDefines = new HashSet<string>(StringComparer.Ordinal);
            foreach (var handle in pdb.GetCustomDebugInformation(System.Reflection.Metadata.EntityHandle.ModuleDefinition))
            {
                var info = pdb.GetCustomDebugInformation(handle);
                if (pdb.GetGuid(info.Kind) != CompilationOptionsKind) continue;
                var pairs = Encoding.UTF8.GetString(pdb.GetBlobBytes(info.Value)).Split('\0');
                for (var i = 0; i + 1 < pairs.Length; i += 2)
                    if (pairs[i] == "define")
                        foreach (var symbol in pairs[i + 1].Split(',', StringSplitOptions.RemoveEmptyEntries))
                            builtDefines.Add(symbol);
            }
            if (!builtDefines.SetEquals(complogDefines))
                return $"{Path.GetFileName(dll)} was compiled with different preprocessor symbols than its baseline";
            return null;
        }
        catch (Exception e)
        {
            return $"{Path.GetFileName(dll)} could not be checked against its baseline ({e.GetType().Name})";
        }
    }

    /// <summary>
    /// First baseline source whose bytes on disk no longer hash to the
    /// baseline's checksum (file name only; a missing file counts), or null
    /// when the tree still IS the baseline apart from <paramref name="exempt"/>.
    /// </summary>
    private static string? ChangedSourceFile(Dictionary<string, SourceText> byPath, HashSet<string> exempt)
    {
        foreach (var (path, text) in byPath)
        {
            if (exempt.Contains(path)) continue;
            try
            {
                using var stream = File.OpenRead(path);
                byte[] onDisk = text.ChecksumAlgorithm switch
                {
                    SourceHashAlgorithm.Sha1 => System.Security.Cryptography.SHA1.HashData(stream),
                    SourceHashAlgorithm.Sha256 => System.Security.Cryptography.SHA256.HashData(stream),
                    _ => Array.Empty<byte>(), // unknown algorithm: unprovable
                };
                if (!onDisk.AsSpan().SequenceEqual(text.GetChecksum().AsSpan()))
                    return Path.GetFileName(path);
            }
            catch
            {
                return Path.GetFileName(path); // unreadable or gone: not the baseline
            }
        }
        return null;
    }

    /// <summary>
    /// First complog document whose checksum disagrees with the dll's portable
    /// PDB (file name only), or null when the pair is coherent. A missing or
    /// unreadable PDB verifies nothing — the engine surfaces its own error at
    /// the first delta and the caller falls back to the build path anyway.
    /// </summary>
    private static string? StaleBaselineFile(string dll, Dictionary<string, SourceText> byPath)
    {
        try
        {
            var pdbPath = Path.ChangeExtension(dll, ".pdb");
            if (!File.Exists(pdbPath)) return null;
            using var pdbStream = File.OpenRead(pdbPath);
            using var provider = System.Reflection.Metadata.MetadataReaderProvider.FromPortablePdbStream(pdbStream);
            var pdbReader = provider.GetMetadataReader();
            var docs = 0;
            var matched = 0;
            foreach (var dh in pdbReader.Documents)
            {
                docs++;
                var d = pdbReader.GetDocument(dh);
                var name = pdbReader.GetString(d.Name);
                if (!byPath.TryGetValue(name, out var text)) continue; // generated doc
                matched++;
                var pdbHash = Convert.ToHexString(pdbReader.GetBlobBytes(d.Hash));
                var textHash = Convert.ToHexString(text.GetChecksum().ToArray());
                if (!string.Equals(pdbHash, textHash, StringComparison.OrdinalIgnoreCase))
                    return Path.GetFileName(name);
            }
            // A PDB whose documents match NOTHING in the compilation is a
            // FOREIGN build (e.g. the same sources compiled in a different
            // tree — its document paths differ wholesale). The engine would
            // find no matching documents either and silently skip every edit
            // (#28); checksum comparison verified nothing above, so refuse.
            if (docs > 0 && matched == 0)
                return $"{Path.GetFileName(dll)} (its pdb's {docs} document(s) match no compilation source — foreign build)";
            return null;
        }
        catch
        {
            return null; // unreadable pdb: let the engine report it on first use
        }
    }
}

/// <summary>
/// Cross-project safety valve for projects whose dependents are NOT all in
/// the session: detects declarations visible outside the file's own
/// assembly-private scope that DISAPPEAR between two versions of a file.
/// Additions and body edits pass; a removed/renamed/re-signatured non-private
/// declaration must rebuild so dependent assemblies (tests, IVT friends)
/// recompile against the new API. Trivia never participates (keys are
/// token/signature based).
/// </summary>
static class ApiGuard
{
    /// <summary>First removed visible declaration's key, or null if none.</summary>
    public static string? RemovedVisibleDeclaration(string oldSource, string newSource)
    {
        var oldKeys = DeclarationKeys(CSharpSyntaxTree.ParseText(oldSource));
        var newKeys = DeclarationKeys(CSharpSyntaxTree.ParseText(newSource));
        foreach (var key in oldKeys)
            if (!newKeys.Contains(key))
                return key;
        return null;
    }

    /// <summary>Attributes that make a method a discoverable test (xUnit, NUnit, MSTest).</summary>
    private static readonly HashSet<string> TestAttributes = new(StringComparer.Ordinal)
    {
        "Fact", "Theory",                       // xUnit
        "Test", "TestCase", "TestCaseSource",   // NUnit
        "TestMethod", "DataTestMethod",         // MSTest
    };

    /// <summary>
    /// Name of the first test-attributed method present in the new source but
    /// not the old, or null. A hot patch would run such a method fine — but
    /// the test runner discovers tests from the assembly on disk, so it would
    /// never be scheduled; only a rebuild surfaces it (issue #12).
    /// </summary>
    public static string? AddedTestMethod(string oldSource, string newSource)
    {
        var oldTests = TestMethodNames(CSharpSyntaxTree.ParseText(oldSource));
        foreach (var name in TestMethodNames(CSharpSyntaxTree.ParseText(newSource)))
            if (!oldTests.Contains(name))
                return name;
        return null;
    }

    private static HashSet<string> TestMethodNames(SyntaxTree tree)
    {
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var m in tree.GetRoot().DescendantNodes()
                     .OfType<Microsoft.CodeAnalysis.CSharp.Syntax.MethodDeclarationSyntax>())
        {
            var isTest = m.AttributeLists
                .SelectMany(l => l.Attributes)
                .Select(a => a.Name.ToString().Split('.').Last())
                .Any(n => TestAttributes.Contains(n)
                    || (n.EndsWith("Attribute", StringComparison.Ordinal)
                        && TestAttributes.Contains(n[..^"Attribute".Length])));
            if (isTest) names.Add(m.Identifier.Text);
        }
        return names;
    }

    private static HashSet<string> DeclarationKeys(SyntaxTree tree)
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in tree.GetRoot().DescendantNodes().OfType<Microsoft.CodeAnalysis.CSharp.Syntax.MemberDeclarationSyntax>())
        {
            if (node is Microsoft.CodeAnalysis.CSharp.Syntax.NamespaceDeclarationSyntax
                or Microsoft.CodeAnalysis.CSharp.Syntax.FileScopedNamespaceDeclarationSyntax)
                continue;
            if (IsPrivate(node)) continue;

            var typeChain = string.Join("+", node.Ancestors()
                .OfType<Microsoft.CodeAnalysis.CSharp.Syntax.TypeDeclarationSyntax>()
                .Reverse().Select(t => t.Identifier.Text + "`" + t.Arity));
            var key = node switch
            {
                Microsoft.CodeAnalysis.CSharp.Syntax.TypeDeclarationSyntax t =>
                    $"{typeChain}{(typeChain.Length > 0 ? "+" : "")}T:{t.Identifier.Text}`{t.Arity}",
                Microsoft.CodeAnalysis.CSharp.Syntax.MethodDeclarationSyntax m =>
                    $"{typeChain}.M:{m.Identifier.Text}`{m.Arity}({string.Join(",", m.ParameterList.Parameters.Select(p => p.Type?.ToString()))})",
                Microsoft.CodeAnalysis.CSharp.Syntax.ConstructorDeclarationSyntax c =>
                    $"{typeChain}.C:({string.Join(",", c.ParameterList.Parameters.Select(p => p.Type?.ToString()))})",
                Microsoft.CodeAnalysis.CSharp.Syntax.PropertyDeclarationSyntax p =>
                    $"{typeChain}.P:{p.Identifier.Text}:{p.Type}",
                Microsoft.CodeAnalysis.CSharp.Syntax.FieldDeclarationSyntax f =>
                    $"{typeChain}.F:{string.Join(",", f.Declaration.Variables.Select(v => v.Identifier.Text))}:{f.Declaration.Type}",
                // Events, indexers, operators, enums…: token-based identity.
                _ => $"{typeChain}.O:{node.Kind()}:{string.Join(" ", node.DescendantTokens().Select(t => t.Text))}",
            };
            keys.Add(key);
        }
        return keys;
    }

    /// <summary>
    /// Private members can't break other assemblies, and same-project files
    /// are recompiled inside the session — only they may vanish freely.
    /// Default member visibility in types is private; explicit modifiers win.
    /// </summary>
    private static bool IsPrivate(Microsoft.CodeAnalysis.CSharp.Syntax.MemberDeclarationSyntax node)
    {
        var mods = node.Modifiers;
        var isPrivate = mods.Any(m => m.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.PrivateKeyword));
        var isVisible = mods.Any(m =>
            m.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.PublicKeyword)
            || m.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.InternalKeyword)
            || m.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ProtectedKeyword));
        if (isPrivate && !mods.Any(m => m.IsKind(Microsoft.CodeAnalysis.CSharp.SyntaxKind.ProtectedKeyword)))
            return true; // private (private protected keeps protected → visible)
        if (isVisible) return false;
        // No modifier: top-level types default internal (visible via IVT);
        // members default private.
        return node is not Microsoft.CodeAnalysis.CSharp.Syntax.BaseTypeDeclarationSyntax
            || node.Parent is Microsoft.CodeAnalysis.CSharp.Syntax.TypeDeclarationSyntax;
    }
}

/// <summary>
/// The first emit of a fresh service is dominated by one-off process costs —
/// JIT of the compiler and the EnC engine, MEF composition — not by the edit:
/// seconds, against ~100 ms for every emit after it. This runs one throwaway
/// Edit-and-Continue round trip on a private one-method project, on a
/// background thread, the moment the service is up: by the time the first
/// real delta is asked for (the complogs still have to load, the testhosts
/// to start) most of that cost is paid. Its own workspace and session; it
/// never touches the real solution. IMPACT_ENC_WARMUP=0 turns it off.
/// </summary>
static class JitWarmup
{
    public static void Start()
    {
        if (Environment.GetEnvironmentVariable("IMPACT_ENC_WARMUP") == "0") return;
        new Thread(Run) { IsBackground = true, Name = "impact-enc-warmup" }.Start();
    }

    private static void Run()
    {
        var debug = Environment.GetEnvironmentVariable("IMPACT_ENC_DEBUG") == "1";
        var dir = Path.Combine(Path.GetTempPath(), "impact-enc-warmup-" + Environment.ProcessId);
        try
        {
            Directory.CreateDirectory(dir);
            var file = Path.Combine(dir, "W.cs");
            var dll = Path.Combine(dir, "W.dll");
            var encoding = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false);
            SourceText Version(int k) => SourceText.From(
                "public static class W { public static int F(int x) { return x + " + k + "; } }\n",
                encoding, SourceHashAlgorithm.Sha256);

            var runtimeDir = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
            var references = new[] { "System.Private.CoreLib.dll", "System.Runtime.dll" }
                .Select(f => Path.Combine(runtimeDir, f))
                .Where(File.Exists)
                .Select(f => (MetadataReference)MetadataReference.CreateFromFile(f));

            using var workspace = ImpactEncWorkspace.Create();
            var projectId = ProjectId.CreateNewId();
            var documentId = DocumentId.CreateNewId(projectId);
            var solution = workspace.CurrentSolution
                .AddProject(ProjectInfo.Create(
                    projectId, VersionStamp.Create(), "W", "W", LanguageNames.CSharp,
                    filePath: Path.Combine(dir, "W.csproj"),
                    outputFilePath: dll,
                    compilationOptions: new CSharpCompilationOptions(
                        OutputKind.DynamicallyLinkedLibrary, optimizationLevel: OptimizationLevel.Debug),
                    parseOptions: CSharpParseOptions.Default,
                    metadataReferences: references))
                .AddDocument(DocumentInfo.Create(
                    documentId, "W.cs",
                    loader: TextLoader.From(TextAndVersion.Create(Version(1), VersionStamp.Create(), file)),
                    filePath: file));
            solution = solution.WithProjectCompilationOutputInfo(
                projectId, solution.GetProject(projectId)!.CompilationOutputInfo.WithAssemblyPath(dll));

            var compilation = solution.GetProject(projectId)!.GetCompilationAsync().GetAwaiter().GetResult()!;
            using (var pe = File.Create(dll))
            using (var pdb = File.Create(Path.ChangeExtension(dll, ".pdb")))
            {
                var emitted = compilation.Emit(pe, pdb, options: new Microsoft.CodeAnalysis.Emit.EmitOptions(
                    debugInformationFormat: Microsoft.CodeAnalysis.Emit.DebugInformationFormat.PortablePdb));
                if (!emitted.Success) return;
            }

            var service = new ImpactHotReloadService(workspace.Services, ImmutableArray.Create("Baseline"));
            service.StartSessionAsync(solution, CancellationToken.None).GetAwaiter().GetResult();
            try
            {
                var updates = service.GetUpdatesAsync(
                    solution.WithDocumentText(documentId, Version(2)),
                    ImmutableDictionary<ProjectId, ImpactHotReloadService.RunningProjectInfo>.Empty,
                    CancellationToken.None).GetAwaiter().GetResult();
                if (debug)
                    Console.Error.WriteLine($"[enc-warmup] {updates.Status}, {updates.ProjectUpdates.Length} update(s)");
                try
                {
                    service.DiscardUpdate();
                }
                catch
                {
                    /* nothing pending */
                }
            }
            finally
            {
                service.EndSession();
            }
        }
        catch (Exception e)
        {
            // Purely an optimization: a failed warm-up costs nothing but the time it saved.
            if (debug) Console.Error.WriteLine($"[enc-warmup] failed: {e.Message}");
        }
        finally
        {
            try
            {
                Directory.Delete(dir, recursive: true);
            }
            catch
            {
                /* temp dir: best effort */
            }
        }
    }
}
