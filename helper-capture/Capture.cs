// Impact file-capture recorder (runs in the private CaptureLoadContext).
//
// Output: one JSON-lines file per process (and part) in IMPACT_CAPTURE_DIR,
// written through, one write per record, so a test run's records are on
// disk the moment the run returns. Record kinds ("k"):
//
//   h     header: pid, runtime, OS, AppContext.BaseDirectory (maps the
//         process to its test project), start time
//   p     file patches applied: "open" (SafeFileHandle.Open overloads) and
//         "dir" (directory enumeration recorded on this OS)
//   fw    test framework patches: name, ok, why
//   fail  this process's capture cannot be trusted, and why
//   m     marker: test class "c" started running with capture applied
//   o     file opened: time "t", path "p", class "c" (absent: no class
//         scope, counts for the whole project), "f":"c" when the open
//         happened inside a process-lifetime cache of another type
//   d     directory enumerated (same fields)
//
// Paths are recorded as the process saw them; the runner maps them to
// source files (src/core/capture.ts). Only paths under IMPACT_CAPTURE_ROOTS
// are recorded at all: that prefix check is the only work an unrelated open
// pays for.

using System.Collections.Concurrent;
using System.Diagnostics;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

namespace ImpactCapture;

public static class Capture
{
    const long MaxPartBytes = 32L * 1024 * 1024;

    static string dir;
    static string[] roots = Array.Empty<string>();
    static StringComparison cmp = StringComparison.Ordinal;
    static readonly object gate = new();
    static FileStream stream;
    static long written;
    static int part;
    static readonly long started = DateTime.UtcNow.Ticks;
    static readonly List<string> statusLines = new();
    static volatile bool active;
    static volatile bool failed;

    [ThreadStatic] static bool busy;
    [ThreadStatic] static string lastPath;
    [ThreadStatic] static string lastScope;

    /// <summary>Class scope set by framework patches; "" = explicitly the whole project (assembly setup).</summary>
    internal static readonly AsyncLocal<string> Explicit = new();
    internal static Func<string> XunitV3Scope;
    internal static Func<string> NUnitScope;

    public static void Start()
    {
        dir = Environment.GetEnvironmentVariable("IMPACT_CAPTURE_DIR");
        if (string.IsNullOrEmpty(dir)) return;
        if (OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()) cmp = StringComparison.OrdinalIgnoreCase;
        var capDir = Norm(dir);
        roots = (Environment.GetEnvironmentVariable("IMPACT_CAPTURE_ROOTS") ?? "")
            .Split('|', StringSplitOptions.RemoveEmptyEntries)
            .Select(Norm)
            .Where(r => r != null)
            .ToArray();
        excluded = capDir;
        busy = true;
        try
        {
            Directory.CreateDirectory(dir);
            Status("{\"k\":\"h\",\"v\":1,\"pid\":" + Environment.ProcessId +
                   ",\"t\":" + Now() +
                   ",\"rt\":" + J(RuntimeInformation.FrameworkDescription) +
                   ",\"ver\":" + J(Environment.Version.ToString()) +
                   ",\"os\":" + J(RuntimeInformation.RuntimeIdentifier) +
                   ",\"base\":" + J(AppContext.BaseDirectory) + "}");
            OpenPart();
        }
        catch
        {
            return; // no output file: the runner sees no capture for this process
        }
        finally
        {
            busy = false;
        }

        if (Environment.GetEnvironmentVariable("IMPACT_CAPTURE_FORCE_FAIL") is { Length: > 0 } forced)
        {
            Fail("capture disabled by IMPACT_CAPTURE_FORCE_FAIL (" + forced + "), simulating an unsupported runtime");
            return;
        }
        // Only x64 is verified. On macOS arm64 (CI, .NET 8-11) tests failed
        // with the patches in place that pass without them, so other
        // architectures report unsupported and run whole projects.
        // IMPACT_CAPTURE_ANY_ARCH=1 lifts this (diagnostics only).
        if (RuntimeInformation.ProcessArchitecture != Architecture.X64 && Environment.GetEnvironmentVariable("IMPACT_CAPTURE_ANY_ARCH") != "1")
        {
            Fail("file capture is only supported on x64 processes, not " + RuntimeInformation.RuntimeIdentifier +
                 " (on osx-arm64 the patches changed test results)");
            return;
        }
        // Someone else's detour engine already in the process (a startup hook
        // of theirs, say): never stack ours on top of it.
        foreach (var a in AppDomain.CurrentDomain.GetAssemblies())
            if (IsForeignDetourer(a)) { Fail("the test process loads its own " + a.GetName().Name + " " + a.GetName().Version); return; }

        // Code Harmony generates may be bound from the default context (seen
        // with Harmony 3 on .NET 11): resolve 0Harmony there to our copy, but
        // only when the default context has none of its own to offer.
        var mine = System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(typeof(Capture).Assembly);
        System.Runtime.Loader.AssemblyLoadContext.Default.Resolving += (_, name) =>
            name.Name == "0Harmony" ? mine?.Assemblies.FirstOrDefault(a => a.GetName().Name == "0Harmony") : null;

        // Harmony's start-up (~0.3 s, mostly JIT) runs on its own thread while
        // the host starts. Nothing that could open a test's files runs before
        // it is done: the load of any assembly that is not the runtime's or
        // the test platform's own (the test framework, its adapter, the test
        // assembly, the code under test) waits for it (OnAssemblyLoad).
        AppDomain.CurrentDomain.AssemblyLoad += (_, e) => OnAssemblyLoad(e.LoadedAssembly);
        var patcher = new Thread(PatchInBackground) { IsBackground = true, Name = "impact-capture-patch" };
        patcher.Start();
    }

    static readonly ManualResetEventSlim ready = new(false);
    [ThreadStatic] static bool patching;

    static void PatchInBackground()
    {
        patching = true;
        busy = true;
        try
        {
            var sw = Stopwatch.StartNew();
            var (open, dirs) = Patches.PatchFiles();
            Status("{\"k\":\"p\",\"open\":" + open + ",\"dir\":" + (dirs ? "true" : "false") + ",\"ms\":" + sw.ElapsedMilliseconds + "}");
            active = true;
        }
        catch (Exception e)
        {
            Fail("file patches failed on " + RuntimeInformation.FrameworkDescription + ": " + Describe(e));
        }
        finally
        {
            busy = false;
            ready.Set();
        }
        if (failed) return;
        foreach (var a in AppDomain.CurrentDomain.GetAssemblies()) OnAssemblyLoad(a);
    }

    /// <summary>The runtime's, the test platform's and the hooks' own assemblies: they run no test code.</summary>
    static bool IsInfrastructure(Assembly a)
    {
        if (System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(a) == System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(typeof(Capture).Assembly)) return true;
        if (a.IsDynamic) return true;
        var n = a.GetName().Name ?? "";
        if (Patches.FrameworkOf(n) != null) return false; // MSTest 3.x lives under Microsoft.VisualStudio.TestPlatform.*
        return n.StartsWith("System.", StringComparison.Ordinal) || n == "System" || n == "mscorlib" || n == "netstandard"
            || n.StartsWith("Microsoft.Win32.", StringComparison.Ordinal) || n == "Microsoft.CSharp" || n == "Microsoft.VisualBasic"
            || n.StartsWith("Microsoft.TestPlatform.", StringComparison.Ordinal) || n.StartsWith("Microsoft.VisualStudio.TestPlatform.", StringComparison.Ordinal)
            || n.StartsWith("testhost", StringComparison.Ordinal) || n == "Newtonsoft.Json"
            || n.StartsWith("Microsoft.Testing.", StringComparison.Ordinal) || n.StartsWith("Microsoft.Extensions.", StringComparison.Ordinal)
            || n == "ImpactHotPatch" || n == "ImpactCapture" || n.StartsWith("Anonymously Hosted", StringComparison.Ordinal);
    }

    static string excluded;

    static string Norm(string p)
    {
        try
        {
            var full = Path.GetFullPath(p);
            return full.EndsWith(Path.DirectorySeparatorChar) ? full : full + Path.DirectorySeparatorChar;
        }
        catch
        {
            return null;
        }
    }

    static bool IsForeignDetourer(Assembly a)
    {
        var n = a.GetName().Name;
        if (n != "0Harmony" && n != "MonoMod.Core" && n != "MonoMod.RuntimeDetour" && n != "MonoMod.Utils") return false;
        return System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(a) != System.Runtime.Loader.AssemblyLoadContext.GetLoadContext(typeof(Capture).Assembly);
    }

    static readonly HashSet<string> frameworksSeen = new();

    static void OnAssemblyLoad(Assembly a)
    {
        if (failed || patching) return;
        if (!ready.IsSet && !IsInfrastructure(a) && !ready.Wait(TimeSpan.FromSeconds(60)))
        {
            Fail("file patches not applied within 60 s");
            return;
        }
        if (failed || !active) return;
        var was = busy;
        busy = true;
        try
        {
            if (IsForeignDetourer(a))
            {
                Fail("the test process loads its own " + a.GetName().Name + " " + a.GetName().Version);
                Patches.UnpatchAll();
                return;
            }
            var n = a.GetName().Name ?? "";
            var fw = Patches.FrameworkOf(n);
            if (fw == null) return;
            lock (frameworksSeen) if (!frameworksSeen.Add(n)) return;
            using (System.Runtime.Loader.AssemblyLoadContext.EnterContextualReflection(typeof(Capture).Assembly))
                Patches.PatchFramework(fw, a);
        }
        catch (Exception e)
        {
            Status("{\"k\":\"fw\",\"n\":" + J(a.GetName().Name) + ",\"ok\":false,\"why\":" + J(Describe(e)) + "}");
        }
        finally
        {
            busy = was;
        }
    }

    internal static string Describe(Exception e)
    {
        if (e is TargetInvocationException { InnerException: not null } t) e = t.InnerException;
        var m = e.GetType().Name + ": " + e.Message;
        return m.Length > 300 ? m.Substring(0, 300) : m;
    }

    // ---- scope ------------------------------------------------------------

    static string CurrentScope()
    {
        var s = Explicit.Value;
        if (s != null) return s.Length == 0 ? null : s;
        try
        {
            return XunitV3Scope?.Invoke() ?? NUnitScope?.Invoke();
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Was this open made inside a process-lifetime cache that is not the
    /// test class's own: a static constructor of another type, or a
    /// Lazy&lt;T&gt;/LazyInitializer whose factory belongs to another type?
    /// A later class reusing that cached value never opens the file, so such
    /// a read counts for the whole project. Only called for opens under the
    /// roots that have a class scope.
    /// </summary>
    static bool InForeignCache(string scope)
    {
        var frames = new StackTrace(3, false).GetFrames();
        Type prev = null;
        foreach (var f in frames)
        {
            var m = f.GetMethod();
            var t = m?.DeclaringType;
            if (t == null) continue;
            var full = t.FullName ?? "";
            if (m.Name == ".cctor") return !SameClass(t, scope);
            if (full.StartsWith("System.Lazy`1", StringComparison.Ordinal) ||
                full.StartsWith("System.LazyHelper", StringComparison.Ordinal) ||
                full.StartsWith("System.Threading.LazyInitializer", StringComparison.Ordinal))
                return prev == null || !SameClass(prev, scope);
            if (!full.StartsWith("System.", StringComparison.Ordinal) &&
                !full.StartsWith("Microsoft.Win32.", StringComparison.Ordinal) &&
                t.Assembly != typeof(Capture).Assembly)
                prev = t;
        }
        return false;
    }

    /// <summary>Type is the scope class, a type nested in it, or compiler-generated inside either.</summary>
    static bool SameClass(Type t, string scope)
    {
        var name = Canon(t.FullName);
        var s = Canon(scope);
        return name == s || name.StartsWith(s + ".", StringComparison.Ordinal);
    }

    internal static string Canon(string n)
    {
        if (n == null) return "";
        var b = n.IndexOf('[');
        if (b >= 0) n = n.Substring(0, b);
        var sb = new StringBuilder(n.Length);
        for (var i = 0; i < n.Length; i++)
        {
            var c = n[i];
            if (c == '`') { while (i + 1 < n.Length && char.IsDigit(n[i + 1])) i++; continue; }
            sb.Append(c == '+' || c == '/' ? '.' : c);
        }
        return sb.ToString();
    }

    // ---- recording ----------------------------------------------------------

    static bool InRoots(string p)
    {
        if (excluded != null && p.StartsWith(excluded, cmp)) return false;
        foreach (var r in roots)
        {
            if (p.StartsWith(r, cmp)) return true;
            if (p.Length == r.Length - 1 && r.StartsWith(p, cmp)) return true;
        }
        return false;
    }

    /// <summary>Set on the self-test thread: its probe folder counts as a root, nothing is written.</summary>
    [ThreadStatic] internal static string SelfTestRoot;

    public static void OnOpen(string path, bool isDir)
    {
        var selfTest = SelfTestRoot;
        if ((!active && selfTest == null) || busy || path == null) return;
        if (selfTest != null ? !path.StartsWith(selfTest, cmp) : !InRoots(path)) return;
        busy = true;
        try
        {
            var scope = selfTest != null ? "Impact.SelfTest" : CurrentScope();
            if (!isDir && ReferenceEquals(path, lastPath) && ReferenceEquals(scope, lastScope)) return; // nested Open overload
            lastPath = path;
            lastScope = scope;
            var foreign = scope != null && InForeignCache(scope);
            if (selfTest != null) return;
            Line("{\"k\":\"" + (isDir ? "d" : "o") + "\",\"t\":" + Now() + ",\"p\":" + J(path) +
                 (scope != null ? ",\"c\":" + J(scope) : "") + (foreign ? ",\"f\":\"c\"" : "") + "}");
        }
        catch
        {
            /* never into the test */
        }
        finally
        {
            busy = false;
        }
    }

    static readonly ConcurrentDictionary<string, long> lastMarker = new();

    /// <summary>Test class `cls` is starting (or running) with capture applied.</summary>
    public static void Marker(string cls)
    {
        if (!active || string.IsNullOrEmpty(cls)) return;
        var was = busy;
        busy = true;
        try
        {
            var now = Now();
            if (lastMarker.TryGetValue(cls, out var prev) && now - prev < 250) return;
            lastMarker[cls] = now;
            Line("{\"k\":\"m\",\"t\":" + now + ",\"c\":" + J(cls) + "}");
        }
        catch
        {
        }
        finally
        {
            busy = was;
        }
    }

    internal static void Fail(string why)
    {
        failed = true;
        active = false;
        Status("{\"k\":\"fail\",\"t\":" + Now() + ",\"why\":" + J(why) + "}");
    }

    internal static void Status(string line)
    {
        lock (gate) statusLines.Add(line);
        Line(line);
    }

    static void OpenPart()
    {
        var name = $"cap-{Environment.ProcessId}-{started}" + (part > 0 ? $"-{part}" : "") + ".jsonl";
        var s = new FileStream(Path.Combine(dir, name), FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete, 1);
        var head = new StringBuilder();
        foreach (var l in statusLines) head.Append(l).Append('\n');
        var bytes = Encoding.UTF8.GetBytes(head.ToString());
        s.Write(bytes, 0, bytes.Length);
        stream = s;
        written = bytes.Length;
        partPath = Path.Combine(dir, name);
        // Windows: an open handle keeps the cache directory from being
        // removed while the host lives on; reopen per record instead.
        if (OperatingSystem.IsWindows()) CloseStream();
    }

    static string partPath;

    static void CloseStream()
    {
        try { stream?.Dispose(); } catch { }
        stream = null;
    }

    static void Line(string line)
    {
        var bytes = Encoding.UTF8.GetBytes(line + "\n");
        lock (gate)
        {
            if (partPath == null) return;
            var was = busy;
            busy = true;
            try
            {
                var s = stream ?? new FileStream(partPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete, 1);
                s.Write(bytes, 0, bytes.Length);
                if (stream == null) s.Dispose();
                written += bytes.Length;
                if (written > MaxPartBytes)
                {
                    CloseStream();
                    part++;
                    OpenPart();
                }
            }
            catch
            {
                /* disk full, directory removed: lose records, never the test */
            }
            finally
            {
                busy = was;
            }
        }
    }

    static long Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    internal static string J(string s)
    {
        if (s == null) return "null";
        var sb = new StringBuilder(s.Length + 2).Append('"');
        foreach (var c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < 32) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }
}
