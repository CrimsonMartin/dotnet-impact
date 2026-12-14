// Harmony patches of the file capture: file opens and directory listings in
// CoreLib, and the class scope of each test framework (docs/file-capture.md).
// Only this class references Harmony; it runs in the private load context.

using System.Collections.Concurrent;
using System.Reflection;
using System.Runtime.CompilerServices;
using HarmonyLib;

namespace ImpactCapture;

internal static class Patches
{
    const BindingFlags All = BindingFlags.Instance | BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly;
    static Harmony harmony;
    static Harmony H => harmony ??= new Harmony("dotnet-impact.capture");

    static HarmonyMethod M(string name) => new(typeof(Patches).GetMethod(name, BindingFlags.Static | BindingFlags.NonPublic));

    [MethodImpl(MethodImplOptions.NoInlining)]
    internal static void UnpatchAll()
    {
        try { harmony?.UnpatchAll("dotnet-impact.capture"); } catch { }
    }

    // ---- files and directories --------------------------------------------

    /// <summary>
    /// Every SafeFileHandle.Open overload that takes a path (all managed file
    /// opens go through one: FileStream, File.*, StreamReader, memory-mapped
    /// files). Directory listings: Interop.Sys.OpenDir on Linux and macOS;
    /// none on Windows. Throws when no open could be patched.
    /// </summary>
    [MethodImpl(MethodImplOptions.NoInlining)]
    internal static (int open, bool dir) PatchFiles()
    {
        var corelib = typeof(object).Assembly;
        var open = 0;
        foreach (var m in typeof(Microsoft.Win32.SafeHandles.SafeFileHandle).GetMethods(All))
        {
            if (m.Name != "Open") continue;
            var ps = m.GetParameters();
            if (ps.Length == 0 || ps[0].ParameterType != typeof(string)) continue;
            H.Patch(m, prefix: M(nameof(OpenPrefix)));
            open++;
        }
        if (open == 0) throw new MissingMethodException("SafeFileHandle", "Open(string, ...)");

        var dir = false;
        // Windows: not recorded. The directory handle is opened through a
        // Kernel32 wrapper that CoreLib's precompiled code inlines, and the
        // patchable callers (the enumerable factories, the generic
        // FileSystemEnumerator<T>) recorded nothing either when tried on
        // .NET 10. Without listings a new file never narrows (dir = false).
        if (!OperatingSystem.IsWindows())
        {
            var sys = corelib.GetType("Interop+Sys");
            foreach (var m in sys?.GetMethods(All) ?? Array.Empty<MethodInfo>())
            {
                if (m.Name != "OpenDir") continue;
                var ps = m.GetParameters();
                if (ps.Length != 1 || ps[0].ParameterType != typeof(string)) continue;
                H.Patch(m, prefix: M(nameof(DirPrefix)));
                dir = true;
                dirMethod = m;
            }
        }
        SelfTest(ref dir);
        return (open, dir);
    }

    static MethodInfo dirMethod;

    /// <summary>
    /// The patched process must behave exactly as before: read back a file
    /// and list a folder written just now, on a thread where that folder
    /// counts as a root, so the whole recording path (scope, stack
    /// inspection) runs inside the patched calls. A wrong file read throws
    /// (the process is unsupported); a wrong listing removes the listing
    /// patch (listings are then reported as not captured).
    /// </summary>
    static void SelfTest(ref bool dir)
    {
        var probe = Path.Combine(Path.GetTempPath(), $"impact-capture-probe-{Environment.ProcessId}-{Environment.TickCount64}");
        try
        {
            Directory.CreateDirectory(probe);
            var f = Path.Combine(probe, "probe.txt");
            File.WriteAllText(f, "impact");
            string read = null;
            string[] listed = null;
            Exception error = null;
            var t = new Thread(() =>
            {
                Capture.SelfTestRoot = Path.GetFullPath(probe);
                try
                {
                    read = File.ReadAllText(f);
                    try { listed = Directory.GetFiles(probe); } catch { }
                }
                catch (Exception e)
                {
                    error = e;
                }
            }) { IsBackground = true, Name = "impact-capture-selftest" };
            t.Start();
            t.Join();
            if (error != null || read != "impact")
                throw new InvalidOperationException("a patched file read returned other content" + (error != null ? ": " + error.Message : ""));
            if (dir)
            {
                if (listed is not { Length: 1 } || Path.GetFileName(listed[0]) != "probe.txt")
                {
                    if (dirMethod != null) H.Unpatch(dirMethod, HarmonyPatchType.Prefix, H.Id);
                    dir = false;
                    Capture.Status("{\"k\":\"note\",\"m\":\"directory listing patch changed listings (" + (listed?.Length ?? -1) + " entries); removed\"}");
                }
            }
        }
        finally
        {
            try { Directory.Delete(probe, true); } catch { }
        }
    }

    static void OpenPrefix(string __0) => Capture.OnOpen(__0, false);
    static void DirPrefix(string __0) => Capture.OnOpen(__0, true);

    // ---- test frameworks -----------------------------------------------------

    internal static string FrameworkOf(string assembly) => assembly switch
    {
        "xunit.execution.dotnet" => "xunit2",
        "xunit.v3.core" => "xunit3",
        "nunit.framework" => "nunit",
        "MSTestAdapter.PlatformServices" or "Microsoft.VisualStudio.TestPlatform.MSTestAdapter.PlatformServices"
            or "MSTest.TestAdapter" or "Microsoft.VisualStudio.TestPlatform.MSTest.TestAdapter" => "mstest",
        "MSTest.TestFramework" or "Microsoft.VisualStudio.TestPlatform.TestFramework" => "mstest-data",
        _ => null,
    };

    [MethodImpl(MethodImplOptions.NoInlining)]
    internal static void PatchFramework(string fw, Assembly a)
    {
        switch (fw)
        {
            case "xunit2": XunitV2(a); break;
            case "xunit3": XunitV3(a); break;
            case "nunit": NUnit(a); break;
            case "mstest": MSTest(a); break;
            case "mstest-data": MSTestData(a); break;
        }
    }

    static void Report(string name, bool ok, string parts, string why = null) =>
        Capture.Status("{\"k\":\"fw\",\"n\":\"" + name + "\",\"ok\":" + (ok ? "true" : "false") +
                       ",\"parts\":" + Capture.J(parts) + (why != null ? ",\"why\":" + Capture.J(why) : "") + "}");

    /// <summary>Patch every declared method `name` of `type`; returns how many.</summary>
    static int Patch(Type type, string name, string prefix, string finalizer = null, Func<MethodInfo, bool> pick = null)
    {
        if (type == null) return 0;
        var n = 0;
        foreach (var m in type.GetMethods(All))
        {
            if (m.Name != name || m.IsAbstract || m.ContainsGenericParameters && m.IsGenericMethodDefinition) continue;
            if (pick != null && !pick(m)) continue;
            H.Patch(m, prefix: prefix != null ? M(prefix) : null, finalizer: finalizer != null ? M(finalizer) : null);
            n++;
        }
        return n;
    }

    // xUnit v2 (xunit.execution.dotnet). Class: XunitTestClassRunner's
    // AfterTestClassStartingAsync runs inside TestClassRunner.RunAsync before
    // the class fixtures are created and the test methods run; the scope set
    // in its prefix stays in RunAsync's execution context for the whole class
    // and ends with it. Discovery: TheoryDiscoverer.Discover enumerates
    // MemberData/ClassData (pre-enumerated theories) for the declaring class.
    static void XunitV2(Assembly a)
    {
        var cls = Patch(a.GetType("Xunit.Sdk.XunitTestClassRunner"), "AfterTestClassStartingAsync", nameof(V2ClassPrefix));
        var disc = Patch(a.GetType("Xunit.Sdk.TheoryDiscoverer"), "Discover", nameof(DiscoverPrefix), nameof(RestoreFinalizer));
        Report("xunit2", cls > 0, $"class:{cls} discover:{disc}", cls > 0 ? null : "XunitTestClassRunner.AfterTestClassStartingAsync not found");
    }

    static void V2ClassPrefix(object __instance)
    {
        try
        {
            var cls = S(__instance, "TestClass.Class.Name");
            if (cls == null) return;
            Capture.Explicit.Value = cls;
            Capture.Marker(cls);
        }
        catch
        {
        }
    }

    // xUnit v3 (xunit.v3.core). Class scope at run time comes from the
    // framework's own TestContext.Current; TestContext.SetForTestClass marks
    // each class as it starts; TheoryDiscoverer.Discover is discovery.
    static void XunitV3(Assembly a)
    {
        var tc = a.GetType("Xunit.TestContext");
        var cur = tc?.GetProperty("Current", BindingFlags.Public | BindingFlags.Static);
        if (cur != null)
        {
            Capture.XunitV3Scope = () =>
            {
                var c = cur.GetValue(null);
                if (c == null) return null;
                return S(c, "TestClass.TestClassName") ?? S(c, "TestCase.TestClassName");
            };
        }
        var mark = Patch(tc, "SetForTestClass", nameof(V3ClassPrefix));
        var disc = Patch(a.GetType("Xunit.v3.TheoryDiscoverer"), "Discover", nameof(DiscoverPrefix), nameof(RestoreFinalizer));
        var ok = cur != null && mark > 0;
        Report("xunit3", ok, $"context:{(cur != null ? 1 : 0)} class:{mark} discover:{disc}", ok ? null : "TestContext.Current/SetForTestClass not found");
    }

    static void V3ClassPrefix(object[] __args)
    {
        try
        {
            if (__args.Length > 0) Capture.Marker(S(__args[0], "TestClassName"));
        }
        catch
        {
        }
    }

    /// <summary>xUnit v2/v3 theory discovery: the test method's class.</summary>
    static void DiscoverPrefix(object[] __args, out string __state)
    {
        __state = Capture.Explicit.Value;
        try
        {
            foreach (var arg in __args)
            {
                var cls = S(arg, "TestClass.TestClassName") ?? S(arg, "TestClass.Class.Name");
                if (cls != null)
                {
                    Capture.Explicit.Value = cls;
                    return;
                }
            }
        }
        catch
        {
        }
    }

    static void RestoreFinalizer(string __state) => Capture.Explicit.Value = __state;

    // NUnit (nunit.framework 3.x-5.x). Run-time scope from
    // TestExecutionContext.CurrentContext.CurrentTest (fixture during
    // OneTimeSetUp, test method during a test); WorkItem.Execute marks each
    // fixture and test; test case, fixture and value sources are discovery.
    static void NUnit(Assembly a)
    {
        var tec = a.GetType("NUnit.Framework.Internal.TestExecutionContext");
        var cur = tec?.GetProperty("CurrentContext", BindingFlags.Public | BindingFlags.Static);
        if (cur != null)
        {
            Capture.NUnitScope = () =>
            {
                var t = G(cur.GetValue(null), "CurrentTest");
                if (t == null) return null;
                var cls = S(t, "ClassName");
                if (cls == null || cls.Contains("AdhocContext")) return null;
                var type = S(t, "TestType");
                return type is "SetUpFixture" or "Assembly" or "TestSuite" ? null : cls;
            };
        }
        var mark = Patch(a.GetType("NUnit.Framework.Internal.Execution.WorkItem"), "Execute", nameof(NUnitWorkItemPrefix));
        var tcs = Patch(a.GetType("NUnit.Framework.TestCaseSourceAttribute"), "GetTestCasesFor", nameof(NUnitMethodSourcePrefix), nameof(RestoreFinalizer));
        var fxs = Patch(a.GetType("NUnit.Framework.TestFixtureSourceAttribute"), "GetParametersFor", nameof(NUnitTypeSourcePrefix), nameof(RestoreFinalizer));
        var vs = Patch(a.GetType("NUnit.Framework.ValueSourceAttribute"), "GetData", nameof(NUnitParameterSourcePrefix), nameof(RestoreFinalizer));
        var ok = cur != null && mark > 0;
        Report("nunit", ok, $"context:{(cur != null ? 1 : 0)} mark:{mark} testcasesource:{tcs} fixturesource:{fxs} valuesource:{vs}",
            ok ? null : "TestExecutionContext.CurrentContext/WorkItem.Execute not found");
    }

    static void NUnitWorkItemPrefix(object __instance)
    {
        try
        {
            var t = G(__instance, "Test");
            var type = S(t, "TestType");
            if (type is "SetUpFixture" or "Assembly" or "TestSuite" or null) return;
            var cls = S(t, "ClassName");
            if (cls != null && !cls.Contains("AdhocContext")) Capture.Marker(cls);
        }
        catch
        {
        }
    }

    static void NUnitMethodSourcePrefix(object[] __args, out string __state)
    {
        __state = Capture.Explicit.Value;
        try
        {
            var cls = __args.Length > 0 ? S(__args[0], "TypeInfo.FullName") : null;
            if (cls != null) Capture.Explicit.Value = cls;
        }
        catch
        {
        }
    }

    static void NUnitTypeSourcePrefix(object[] __args, out string __state)
    {
        __state = Capture.Explicit.Value;
        try
        {
            if (__args.Length > 0 && __args[0] is Type t && t.FullName != null) Capture.Explicit.Value = t.FullName;
        }
        catch
        {
        }
    }

    static void NUnitParameterSourcePrefix(object[] __args, out string __state)
    {
        __state = Capture.Explicit.Value;
        try
        {
            var cls = __args.Length > 0 ? S(__args[0], "Method.TypeInfo.FullName") : null;
            if (cls != null) Capture.Explicit.Value = cls;
        }
        catch
        {
        }
    }

    // MSTest (adapter 3.x/4.x, VSTest and Testing Platform alike). No ambient
    // current test: UnitTestRunner.RunSingleTest(Async) runs one test
    // including its ClassInitialize, so its prefix sets the scope for that
    // flow and marks the class; assembly initialize/cleanup are the whole
    // project; DynamicData is discovery.
    static void MSTest(Assembly a)
    {
        var runner = a.GetType("Microsoft.VisualStudio.TestPlatform.MSTest.TestAdapter.Execution.UnitTestRunner");
        if (runner == null) return; // the other adapter assembly holds it
        var mark = Patch(runner, "RunSingleTestAsync", nameof(MSTestTestPrefix), nameof(RestoreFinalizer))
                   + Patch(runner, "RunSingleTest", nameof(MSTestTestPrefix), nameof(RestoreFinalizer));
        var asm = a.GetType("Microsoft.VisualStudio.TestPlatform.MSTest.TestAdapter.Execution.TestAssemblyInfo");
        var whole = 0;
        foreach (var name in new[] { "RunAssemblyInitializeAsync", "RunAssemblyInitialize", "ExecuteAssemblyCleanupAsync", "ExecuteAssemblyCleanup", "RunAssemblyCleanup" })
            whole += Patch(asm, name, nameof(ProjectScopePrefix), nameof(RestoreFinalizer));
        foreach (var name in new[] { "RunAssemblyCleanupAsync", "RunAssemblyCleanup", "ForceCleanup" })
            whole += Patch(runner, name, nameof(ProjectScopePrefix), nameof(RestoreFinalizer));
        Report("mstest", mark > 0, $"test:{mark} assembly:{whole}", mark > 0 ? null : "UnitTestRunner.RunSingleTest(Async) not found");
    }

    static void MSTestData(Assembly a)
    {
        var n = Patch(a.GetType("Microsoft.VisualStudio.TestTools.UnitTesting.DynamicDataAttribute"), "GetData", nameof(MSTestDataPrefix), nameof(RestoreFinalizer));
        Report("mstest-data", true, $"dynamicdata:{n}");
    }

    static void MSTestTestPrefix(object[] __args, out string __state)
    {
        __state = Capture.Explicit.Value;
        try
        {
            if (__args.Length == 0) return;
            var cls = S(__args[0], "TestMethod.FullClassName") ?? S(__args[0], "FullClassName");
            if (cls == null) return;
            Capture.Explicit.Value = cls;
            Capture.Marker(cls);
        }
        catch
        {
        }
    }

    static void MSTestDataPrefix(object[] __args, out string __state)
    {
        __state = Capture.Explicit.Value;
        try
        {
            if (__args.Length > 0 && __args[0] is MethodInfo mi && (mi.ReflectedType ?? mi.DeclaringType)?.FullName is { } cls)
                Capture.Explicit.Value = cls;
        }
        catch
        {
        }
    }

    static void ProjectScopePrefix(out string __state)
    {
        __state = Capture.Explicit.Value;
        Capture.Explicit.Value = "";
    }

    // ---- reflection helpers --------------------------------------------------

    static readonly ConcurrentDictionary<(Type, string), PropertyInfo> props = new();

    /// <summary>Property path getter that sees non-public and interface-declared properties.</summary>
    internal static object G(object o, string path)
    {
        foreach (var name in path.Split('.'))
        {
            if (o == null) return null;
            var p = props.GetOrAdd((o.GetType(), name), static k => Find(k.Item1, k.Item2));
            if (p == null) return null;
            o = p.GetValue(o);
        }
        return o;
    }

    static PropertyInfo Find(Type type, string name)
    {
        for (var t = type; t != null; t = t.BaseType)
        {
            var p = t.GetProperty(name, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic | BindingFlags.DeclaredOnly);
            if (p != null && p.GetIndexParameters().Length == 0) return p;
        }
        foreach (var i in type.GetInterfaces())
        {
            var p = i.GetProperty(name);
            if (p != null && p.GetIndexParameters().Length == 0) return p;
        }
        return null;
    }

    internal static string S(object o, string path) => G(o, path) as string;
}
