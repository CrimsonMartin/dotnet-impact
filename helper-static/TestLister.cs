// Test listing from build metadata.
//
//   ImpactStaticMap --list-tests <input.json>
//     input.json: [{ "csproj": "tests/X/X.csproj", "dlls": ["/abs/bin/Debug/net10.0/X.dll"] }]
//   stdout: { "projects": { "tests/X/X.csproj": ["Ns.Class.Method", ...] },
//            "failed":   [{ "csproj": "...", "reason": "..." }] }
//
// Reads the BUILT test assembly's metadata and lists the test methods a
// framework would report, as vstest-style FQNs (Ns.Outer+Inner.Method), without
// starting a test host: milliseconds per assembly instead of the seconds a
// `dotnet test --list-tests` process costs per project.
//
// What counts as a test:
//   * a method carrying a test attribute — xunit [Fact]/[Theory], NUnit
//     [Test]/[TestCase]/[TestCaseSource]/[Theory]/combining strategies, MSTest
//     [TestMethod]/[DataTestMethod] — or any attribute DERIVED from one of
//     those (the attribute's base chain and interfaces are followed across the
//     assemblies sitting next to the test dll);
//   * declared on the class itself or INHERITED from a base class (abstract
//     fixtures, also in another assembly): reported under the concrete class.
//
// This listing is a fast first answer; the framework's own listing confirms it
// afterwards. So the rule for every doubtful shape is OVER-LIST: an extra name
// shows up as a visible mismatch and is corrected, a missing one would be a
// test silently absent from the tree. An attribute whose base type cannot be
// resolved counts as a test attribute when any name in its chain looks like
// one (Fact/Theory/Test).

using System.Reflection;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Text.Json;

static class TestLister
{
    enum Kind { None, Xunit, NUnit, MSTest, Unsure }

    sealed class Asm : IDisposable
    {
        public required string Path;
        public required PEReader Pe;
        public required MetadataReader Md;
        Dictionary<string, TypeDefinitionHandle>? _byName;

        public Dictionary<string, TypeDefinitionHandle> ByName
        {
            get
            {
                if (_byName != null) return _byName;
                var map = new Dictionary<string, TypeDefinitionHandle>(StringComparer.Ordinal);
                foreach (var h in Md.TypeDefinitions) map[FullName(Md, h)] = h;
                return _byName = map;
            }
        }

        public void Dispose() => Pe.Dispose();
    }

    /** A type we could open, or only the name of one we could not. */
    readonly record struct TypeRefInfo(Asm? Asm, TypeDefinitionHandle Handle, string Name)
    {
        public bool Resolved => Asm != null;
    }

    sealed class World : IDisposable
    {
        readonly string _dir;
        readonly Dictionary<string, Asm?> _loaded = new(StringComparer.OrdinalIgnoreCase);
        public readonly Dictionary<(string, int), Kind> AttrKinds = new();

        public World(string dir) => _dir = dir;

        public Asm? Open(string path)
        {
            if (_loaded.TryGetValue(path, out var cached)) return cached;
            Asm? asm = null;
            try
            {
                var pe = new PEReader(File.OpenRead(path));
                if (pe.HasMetadata) asm = new Asm { Path = path, Pe = pe, Md = pe.GetMetadataReader() };
                else pe.Dispose();
            }
            catch
            {
                /* unreadable / mid-rewrite: treated as unresolvable */
            }
            _loaded[path] = asm;
            return asm;
        }

        /** An assembly referenced by simple name: looked for next to the test dll. */
        public Asm? ByAssemblyName(string name)
        {
            foreach (var ext in new[] { ".dll", ".exe" })
            {
                var p = System.IO.Path.Combine(_dir, name + ext);
                if (File.Exists(p)) return Open(p);
            }
            return null;
        }

        public void Dispose()
        {
            foreach (var a in _loaded.Values) a?.Dispose();
        }
    }

    static string FullName(MetadataReader md, TypeDefinitionHandle h)
    {
        var td = md.GetTypeDefinition(h);
        var name = md.GetString(td.Name);
        var declaring = td.GetDeclaringType();
        if (!declaring.IsNil) return FullName(md, declaring) + "+" + name;
        var ns = md.GetString(td.Namespace);
        return ns.Length > 0 ? ns + "." + name : name;
    }

    static string RefName(MetadataReader md, TypeReferenceHandle h)
    {
        var tr = md.GetTypeReference(h);
        var name = md.GetString(tr.Name);
        if (tr.ResolutionScope.Kind == HandleKind.TypeReference)
            return RefName(md, (TypeReferenceHandle)tr.ResolutionScope) + "+" + name;
        var ns = md.GetString(tr.Namespace);
        return ns.Length > 0 ? ns + "." + name : name;
    }

    /** Find a type by full name in `asm`, following type forwarders. */
    static TypeRefInfo Lookup(World world, Asm asm, string fullName, int depth = 0)
    {
        if (asm.ByName.TryGetValue(fullName, out var h)) return new TypeRefInfo(asm, h, fullName);
        if (depth > 8) return new TypeRefInfo(null, default, fullName);
        // Forwarded (facade assemblies): only top-level types carry a forwarder.
        var top = fullName.Split('+')[0];
        foreach (var eh in asm.Md.ExportedTypes)
        {
            var et = asm.Md.GetExportedType(eh);
            if (et.Implementation.Kind != HandleKind.AssemblyReference) continue;
            var ns = asm.Md.GetString(et.Namespace);
            var n = asm.Md.GetString(et.Name);
            if ((ns.Length > 0 ? ns + "." + n : n) != top) continue;
            var target = asm.Md.GetAssemblyReference((AssemblyReferenceHandle)et.Implementation);
            var next = world.ByAssemblyName(asm.Md.GetString(target.Name));
            return next != null ? Lookup(world, next, fullName, depth + 1) : new TypeRefInfo(null, default, fullName);
        }
        return new TypeRefInfo(null, default, fullName);
    }

    /** Resolve a TypeDef/TypeRef/TypeSpec token seen in `asm` to a type (or just its name). */
    static TypeRefInfo Resolve(World world, Asm asm, EntityHandle h)
    {
        var md = asm.Md;
        switch (h.Kind)
        {
            case HandleKind.TypeDefinition:
                return new TypeRefInfo(asm, (TypeDefinitionHandle)h, FullName(md, (TypeDefinitionHandle)h));
            case HandleKind.TypeReference:
            {
                var name = RefName(md, (TypeReferenceHandle)h);
                // The outermost enclosing reference names the assembly.
                var scope = md.GetTypeReference((TypeReferenceHandle)h).ResolutionScope;
                while (scope.Kind == HandleKind.TypeReference)
                    scope = md.GetTypeReference((TypeReferenceHandle)scope).ResolutionScope;
                if (scope.Kind == HandleKind.AssemblyReference)
                {
                    var ar = md.GetAssemblyReference((AssemblyReferenceHandle)scope);
                    var target = world.ByAssemblyName(md.GetString(ar.Name));
                    return target != null ? Lookup(world, target, name) : new TypeRefInfo(null, default, name);
                }
                return Lookup(world, asm, name); // module-scoped: same assembly
            }
            case HandleKind.TypeSpecification:
            {
                // Base<T>: GENERICINST (CLASS|VALUETYPE) <TypeDefOrRef> ...
                try
                {
                    var blob = md.GetBlobReader(md.GetTypeSpecification((TypeSpecificationHandle)h).Signature);
                    if (blob.ReadSignatureTypeCode() == SignatureTypeCode.GenericTypeInstance)
                    {
                        blob.ReadSignatureTypeCode();
                        var inner = blob.ReadTypeHandle();
                        if (!inner.IsNil && inner.Kind != HandleKind.TypeSpecification) return Resolve(world, asm, inner);
                    }
                }
                catch
                {
                    /* malformed signature: unresolvable */
                }
                return new TypeRefInfo(null, default, "?");
            }
            default:
                return new TypeRefInfo(null, default, "?");
        }
    }

    static readonly HashSet<string> XunitRoots = new(StringComparer.Ordinal)
    {
        "Xunit.FactAttribute", "Xunit.TheoryAttribute",
        "Xunit.v3.IFactAttribute", "Xunit.v3.ITheoryAttribute",
    };
    static readonly HashSet<string> NUnitRoots = new(StringComparer.Ordinal)
    {
        "NUnit.Framework.TestAttribute", "NUnit.Framework.TestCaseAttribute",
        "NUnit.Framework.TestCaseSourceAttribute", "NUnit.Framework.TheoryAttribute",
        "NUnit.Framework.CombiningStrategyAttribute", "NUnit.Framework.CombinatorialAttribute",
        "NUnit.Framework.PairwiseAttribute", "NUnit.Framework.SequentialAttribute",
        "NUnit.Framework.Interfaces.ITestBuilder", "NUnit.Framework.Interfaces.ISimpleTestBuilder",
    };
    static readonly HashSet<string> MSTestRoots = new(StringComparer.Ordinal)
    {
        "Microsoft.VisualStudio.TestTools.UnitTesting.TestMethodAttribute",
        "Microsoft.VisualStudio.TestTools.UnitTesting.DataTestMethodAttribute",
    };
    const string MSTestClassAttr = "Microsoft.VisualStudio.TestTools.UnitTesting.TestClassAttribute";

    static Kind RootKind(string name) =>
        XunitRoots.Contains(name) ? Kind.Xunit
        : NUnitRoots.Contains(name) ? Kind.NUnit
        : MSTestRoots.Contains(name) ? Kind.MSTest
        : Kind.None;

    static bool LooksLikeTestAttribute(string fullName)
    {
        var simple = fullName[(Math.Max(fullName.LastIndexOf('.'), fullName.LastIndexOf('+')) + 1)..];
        return simple.Contains("Fact") || simple.Contains("Theory") || simple.Contains("Test");
    }

    /** The attribute's type, from its constructor token. */
    static EntityHandle AttributeType(MetadataReader md, CustomAttributeHandle cah)
    {
        var ctor = md.GetCustomAttribute(cah).Constructor;
        return ctor.Kind switch
        {
            HandleKind.MethodDefinition => md.GetMethodDefinition((MethodDefinitionHandle)ctor).GetDeclaringType(),
            HandleKind.MemberReference => md.GetMemberReference((MemberReferenceHandle)ctor).Parent,
            _ => default,
        };
    }

    /**
     * Does this attribute type make a method a test? Follows the base chain
     * and the interfaces along it; an unresolvable link is decided by name.
     */
    static Kind Classify(World world, Asm asm, EntityHandle attrType)
    {
        if (attrType.IsNil) return Kind.None;
        var key = (asm.Path, MetadataTokens.GetToken(attrType));
        if (world.AttrKinds.TryGetValue(key, out var known)) return known;
        var kind = ClassifyChain(world, Resolve(world, asm, attrType));
        world.AttrKinds[key] = kind;
        return kind;
    }

    static Kind ClassifyChain(World world, TypeRefInfo type)
    {
        var suspicious = false;
        for (var depth = 0; depth < 32; depth++)
        {
            var k = RootKind(type.Name);
            if (k != Kind.None) return k;
            suspicious |= LooksLikeTestAttribute(type.Name);
            if (!type.Resolved)
            {
                // Framework base classes (System.Attribute) end every ordinary
                // attribute's chain: not a test. Anything else we cannot open
                // is decided by the names seen on the way up — over-list.
                if (type.Name == "System.Attribute" || type.Name == "System.Object") return Kind.None;
                return suspicious && !type.Name.StartsWith("System.", StringComparison.Ordinal) ? Kind.Unsure : Kind.None;
            }
            var asm = type.Asm!;
            var td = asm.Md.GetTypeDefinition(type.Handle);
            foreach (var ih in td.GetInterfaceImplementations())
            {
                var iface = asm.Md.GetInterfaceImplementation(ih).Interface;
                var ik = RootKind(Resolve(world, asm, iface).Name);
                if (ik != Kind.None) return ik;
            }
            if (td.BaseType.IsNil) return Kind.None;
            type = Resolve(world, asm, td.BaseType);
        }
        return Kind.None;
    }

    static bool IsPublicType(MetadataReader md, TypeDefinitionHandle h)
    {
        var td = md.GetTypeDefinition(h);
        var vis = td.Attributes & TypeAttributes.VisibilityMask;
        if (vis == TypeAttributes.Public) return true;
        if (vis != TypeAttributes.NestedPublic) return false;
        var declaring = td.GetDeclaringType();
        return !declaring.IsNil && IsPublicType(md, declaring);
    }

    static bool IsGenericOrInGeneric(MetadataReader md, TypeDefinitionHandle h)
    {
        var td = md.GetTypeDefinition(h);
        if (td.GetGenericParameters().Count > 0) return true;
        var declaring = td.GetDeclaringType();
        return !declaring.IsNil && IsGenericOrInGeneric(md, declaring);
    }

    static bool HasAttributeNamed(World world, Asm asm, CustomAttributeHandleCollection attrs, string rootName)
    {
        foreach (var cah in attrs)
        {
            var t = AttributeType(asm.Md, cah);
            if (t.IsNil) continue;
            var type = Resolve(world, asm, t);
            for (var depth = 0; depth < 32; depth++)
            {
                if (type.Name == rootName) return true;
                if (!type.Resolved) break;
                var td = type.Asm!.Md.GetTypeDefinition(type.Handle);
                if (td.BaseType.IsNil) break;
                type = Resolve(world, type.Asm, td.BaseType);
            }
        }
        return false;
    }

    static List<string> ListAssembly(World world, Asm asm)
    {
        var md = asm.Md;
        var found = new SortedSet<string>(StringComparer.Ordinal);
        // MSTest only looks at non-public classes/methods when the assembly opts in.
        var discoverInternals = false;
        foreach (var cah in md.GetAssemblyDefinition().GetCustomAttributes())
        {
            var t = AttributeType(md, cah);
            if (!t.IsNil && Resolve(world, asm, t).Name.EndsWith("DiscoverInternalsAttribute", StringComparison.Ordinal))
                discoverInternals = true;
        }

        foreach (var th in md.TypeDefinitions)
        {
            var td = md.GetTypeDefinition(th);
            var attrs = td.Attributes;
            if ((attrs & TypeAttributes.Interface) != 0) continue;
            // Abstract fixtures are listed through their concrete subclasses;
            // static classes (abstract + sealed) can hold xunit tests.
            if ((attrs & TypeAttributes.Abstract) != 0 && (attrs & TypeAttributes.Sealed) == 0) continue;
            var className = FullName(md, th);
            if (className.Contains('<') || className == "<Module>") continue; // compiler-generated
            // An open generic class is never a runnable fixture by itself.
            if (IsGenericOrInGeneric(md, th)) continue;

            var classPublic = IsPublicType(md, th);
            bool? mstestClass = null; // computed on first need
            var seen = new HashSet<string>(StringComparer.Ordinal);

            // The class itself, then every base class we can open.
            var current = new TypeRefInfo(asm, th, className);
            for (var depth = 0; depth < 64 && current.Resolved; depth++)
            {
                var casm = current.Asm!;
                var cmd = casm.Md;
                var ctd = cmd.GetTypeDefinition(current.Handle);
                foreach (var mh in ctd.GetMethods())
                {
                    var m = cmd.GetMethodDefinition(mh);
                    if ((m.Attributes & MethodAttributes.SpecialName) != 0) continue; // ctors, accessors
                    var kind = Kind.None;
                    foreach (var cah in m.GetCustomAttributes())
                    {
                        var k = Classify(world, casm, AttributeType(cmd, cah));
                        if (k == Kind.None) continue;
                        kind = k;
                        // A definite framework beats "looks like a test attribute".
                        if (k != Kind.Unsure) break;
                    }
                    if (kind == Kind.None) continue;
                    var name = cmd.GetString(m.Name);
                    if (name.Contains('<')) continue; // local functions / lambdas
                    var methodPublic = (m.Attributes & MethodAttributes.MemberAccessMask) == MethodAttributes.Public;
                    var include = kind switch
                    {
                        // xunit reflects over exported types only, but takes
                        // their non-public methods too.
                        Kind.Xunit => classPublic,
                        // MSTest: [TestClass] on a public class, public method
                        // (unless the assembly asks for internals).
                        Kind.MSTest => (discoverInternals || (classPublic && methodPublic))
                            && (mstestClass ??= InChainHasAttribute(world, asm, th, MSTestClassAttr)),
                        // NUnit reports non-public fixtures and methods (as
                        // not runnable); unknown attribute families: over-list.
                        _ => true,
                    };
                    if (include && seen.Add(name)) found.Add(className + "." + name);
                }
                if (ctd.BaseType.IsNil) break;
                current = Resolve(world, casm, ctd.BaseType);
            }
        }
        return found.ToList();
    }

    /** `rootName` (or a subclass of it) on the class or any base class we can open. */
    static bool InChainHasAttribute(World world, Asm asm, TypeDefinitionHandle th, string rootName)
    {
        var current = new TypeRefInfo(asm, th, "");
        for (var depth = 0; depth < 64 && current.Resolved; depth++)
        {
            var td = current.Asm!.Md.GetTypeDefinition(current.Handle);
            if (HasAttributeNamed(world, current.Asm, td.GetCustomAttributes(), rootName)) return true;
            if (td.BaseType.IsNil) break;
            current = Resolve(world, current.Asm, td.BaseType);
        }
        return false;
    }

    sealed class Input
    {
        public string Csproj { get; set; } = "";
        public List<string> Dlls { get; set; } = new();
    }

    public static int Run(string inputPath)
    {
        var opts = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };
        var inputs = JsonSerializer.Deserialize<List<Input>>(File.ReadAllText(inputPath), opts) ?? new();
        var projects = new SortedDictionary<string, List<string>>(StringComparer.Ordinal);
        var failed = new List<Dictionary<string, string>>();
        foreach (var input in inputs)
        {
            try
            {
                var all = new SortedSet<string>(StringComparer.Ordinal);
                if (input.Dlls.Count == 0) throw new InvalidOperationException("no built assembly");
                foreach (var dll in input.Dlls) // one per target framework: union
                {
                    using var world = new World(System.IO.Path.GetDirectoryName(dll)!);
                    var asm = world.Open(dll) ?? throw new InvalidOperationException($"cannot read {dll}");
                    foreach (var m in ListAssembly(world, asm)) all.Add(m);
                }
                projects[input.Csproj] = all.ToList();
            }
            catch (Exception e)
            {
                failed.Add(new Dictionary<string, string> { ["csproj"] = input.Csproj, ["reason"] = e.Message });
            }
        }
        Console.Out.Write(JsonSerializer.Serialize(new { projects, failed }));
        return 0;
    }
}
