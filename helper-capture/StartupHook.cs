// Impact file-capture startup hook: bootstrap.
//
// Injected into test processes through DOTNET_STARTUP_HOOKS while file
// capture is on (docs/file-capture.md); without IMPACT_CAPTURE_DIR it does
// nothing. It records which files under the repository, its shadow worktree
// and their build outputs each test class opens, so a changed data file can
// run only the classes that read it.
//
// This class runs in the default AssemblyLoadContext, the test's own. It
// never touches Harmony: it loads a second copy of this assembly, and
// 0Harmony.dll next to it, into a private load context and starts the
// recorder there. A test project that references Harmony or MonoMod itself
// keeps its own copy; the recorder notices one being loaded and reports the
// process as unsupported (Capture.OnAssemblyLoad).
//
// Nothing here may throw into the host: every failure is written to the
// capture directory as the reason this process cannot be trusted, and the
// runner then falls back to running whole projects.

using System.Reflection;
using System.Runtime.Loader;

internal sealed class StartupHook
{
    public static void Initialize()
    {
        string dir = null;
        try
        {
            dir = Environment.GetEnvironmentVariable("IMPACT_CAPTURE_DIR");
            if (string.IsNullOrEmpty(dir)) return;
            // `dotnet test -e` reaches the test platform's own processes too;
            // they run no tests, so they never pay for Harmony.
            var entry = Assembly.GetEntryAssembly()?.GetName().Name;
            if (entry is "vstest.console" or "datacollector" or "dotnet" or "MSBuild" or "testhost.datacollector") return;
            var self = typeof(StartupHook).Assembly.Location;
            var ctx = new CaptureLoadContext(Path.GetDirectoryName(self));
            var asm = ctx.LoadFromAssemblyPath(self);
            asm.GetType("ImpactCapture.Capture", true).GetMethod("Start", BindingFlags.Public | BindingFlags.Static)!.Invoke(null, null);
        }
        catch (Exception e)
        {
            BootstrapFailure(dir, e);
        }
    }

    /// <summary>The recorder never started: leave a header that says why, so the runner reports it.</summary>
    private static void BootstrapFailure(string dir, Exception e)
    {
        if (string.IsNullOrEmpty(dir)) return;
        try
        {
            if (e is TargetInvocationException { InnerException: not null } tie) e = tie.InnerException;
            Directory.CreateDirectory(dir);
            var pid = Environment.ProcessId;
            var why = (e.GetType().Name + ": " + e.Message).Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\n", " ").Replace("\r", " ");
            File.WriteAllText(
                Path.Combine(dir, $"cap-{pid}-{DateTime.UtcNow.Ticks}.jsonl"),
                "{\"k\":\"h\",\"v\":1,\"pid\":" + pid + ",\"t\":" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + "}\n" +
                "{\"k\":\"fail\",\"why\":\"" + why + "\"}\n");
        }
        catch
        {
            /* nothing left to report with */
        }
    }
}

/// <summary>
/// Private context for the recorder and Harmony. Only these two assemblies
/// are loaded here; everything else (the BCL, test frameworks) resolves from
/// the default context, so the patches see the same types the test runs on.
/// </summary>
internal sealed class CaptureLoadContext : AssemblyLoadContext
{
    private readonly string dir;

    public CaptureLoadContext(string dir) : base("impact-capture", isCollectible: false)
    {
        this.dir = dir;
    }

    /// <summary>
    /// Harmony 2.4.3 for .NET 8-10; .NET 11 and later need Harmony 3
    /// (2.x refuses: "CoreCLR version 11.0.x is not supported"), shipped
    /// next to it in harmony3/. Same API surface for what the patches use.
    /// IMPACT_CAPTURE_HARMONY=2|3 overrides the choice (diagnostics).
    /// </summary>
    internal static string HarmonyPath(string dir)
    {
        var pick = Environment.GetEnvironmentVariable("IMPACT_CAPTURE_HARMONY");
        var three = pick == "3" || pick != "2" && Environment.Version.Major >= 11;
        return three ? Path.Combine(dir, "harmony3", "0Harmony.dll") : Path.Combine(dir, "0Harmony.dll");
    }

    protected override Assembly Load(AssemblyName name)
    {
        var p = name.Name switch
        {
            "0Harmony" => HarmonyPath(dir),
            "ImpactCapture" => Path.Combine(dir, "ImpactCapture.dll"),
            _ => null,
        };
        return p != null && File.Exists(p) ? LoadFromAssemblyPath(p) : null;
    }
}
