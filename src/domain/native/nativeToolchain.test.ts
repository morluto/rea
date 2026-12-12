import { describe, expect, it } from "vitest";
import {
  classifyToolchainMarkers,
  matchToolchainMarkers,
  TOOLCHAIN_MARKERS,
} from "./nativeToolchain.js";

const ids = (value: string) =>
  matchToolchainMarkers(value).map((hit) => hit.marker.id);

const marker = (
  id: string,
  versions: readonly string[] = [],
): {
  id: string;
  language: (typeof TOOLCHAIN_MARKERS)[number]["language"];
  strength: (typeof TOOLCHAIN_MARKERS)[number]["strength"];
  versions: string[];
} => {
  const definition = TOOLCHAIN_MARKERS.find((entry) => entry.id === id);
  if (definition === undefined) throw new Error(`No marker ${id}`);
  return {
    id,
    language: definition.language,
    strength: definition.strength,
    versions: [...versions],
  };
};

describe("toolchain marker matching", () => {
  it("matches symbol names with or without one leading underscore", () => {
    expect(ids("NimMain")).toEqual(["nim.NimMain"]);
    expect(ids("_NimMain")).toEqual(["nim.NimMain"]);
    expect(ids("__NimMain")).toEqual([]);
    expect(ids("_hs_init")).toEqual(["haskell.hs_init"]);
    // Mach-O spells the D symbol _Dmain as __Dmain.
    expect(ids("__Dmain")).toEqual(["d._Dmain"]);
    expect(ids("__D4core6thread5Fiber6__ctorMFZv")).toEqual([
      "d.druntime_symbol",
    ]);
  });

  it("does not strip an underscore from runtime text", () => {
    expect(ids("GHCRTS")).toEqual(["haskell.GHCRTS"]);
    expect(ids("_GHCRTS")).toEqual([]);
  });

  it("counts one string once per language, preferring the strong marker", () => {
    // caml_main is also a caml_* name; it counts only as the strong marker.
    expect(ids("caml_main")).toEqual(["ocaml.caml_main"]);
    expect(ids("caml_alloc_shr")).toEqual(["ocaml.caml_symbol"]);
    expect(ids("std.builtin.default_panic")).toEqual(["zig.std_builtin"]);
    expect(ids("_D3std5stdio4File6__dtorMFNfZv")).toEqual(["d.phobos_symbol"]);
  });

  it("captures a version only from a marker that states it", () => {
    expect(matchToolchainMarkers("zig 0.13.0")).toMatchObject([
      { marker: { id: "zig.producer" }, version: "0.13.0" },
    ]);
    expect(
      matchToolchainMarkers("The OCaml runtime, version 4.14.1"),
    ).toMatchObject([
      { marker: { id: "ocaml.runtime_version" }, version: "4.14.1" },
    ]);
    expect(matchToolchainMarkers("Digital Mars D v2.106.0")).toMatchObject([
      { marker: { id: "d.producer" }, version: "2.106.0" },
    ]);
    expect(matchToolchainMarkers("NimMain")[0]?.version).toBeNull();
    expect(ids("zig 0.13")).toEqual([]);
  });

  it("does not match exact or end-anchored markers on an unterminated run", () => {
    // A run cut by the scan budget is only a prefix: GHCRTSX begins GHCRTS.
    expect(
      matchToolchainMarkers("GHCRTS", false).map((hit) => hit.marker.id),
    ).toEqual([]);
    expect(
      matchToolchainMarkers(`caml_${"a".repeat(64)}`, false).map(
        (hit) => hit.marker.id,
      ),
    ).toEqual([]);
    expect(ids("GHCRTS")).toEqual(["haskell.GHCRTS"]);
    // gfortran check messages are prefixes: a cut run and its stored string agree.
    for (const terminated of [true, false])
      expect(
        matchToolchainMarkers(
          "In file '../src/hello.f90', around line 36",
          terminated,
        ).map((hit) => hit.marker.id),
        String(terminated),
      ).toEqual(["fortran.gfortran_check_message"]);
    // A source path may itself contain an apostrophe.
    for (const terminated of [true, false])
      expect(
        matchToolchainMarkers(
          "In file '../O'Brien/hello.f90', around line 36",
          terminated,
        ).map((hit) => hit.marker.id),
        String(terminated),
      ).toEqual(["fortran.gfortran_check_message"]);
    expect(ids("In file '../src/hello.f90', around line 36 (x)")).toEqual([
      "fortran.gfortran_check_message",
    ]);
    // Both Intel module forms need the whole name: the scan can stop inside
    // geometry_mp_circle_area_x at a trailing underscore.
    for (const value of ["geometry_mp_circle_area_", "GEOMETRY_mp_CIRCLE_AREA"])
      expect(
        matchToolchainMarkers(value, false).map((hit) => hit.marker.id),
        value,
      ).toEqual([]);
  });

  it("does not match near misses", () => {
    for (const value of [
      "NimMainX",
      "hs_initialize",
      "attempt to unwrap errors",
      "caml_",
      "OCAMLRUNPARAMS",
      "_D",
      "Dmain",
    ])
      expect(ids(value), value).toEqual([]);
  });

  it("gives each language at most one version marker", () => {
    for (const language of ["nim", "zig", "haskell", "ocaml", "d", "fortran"])
      expect(
        TOOLCHAIN_MARKERS.filter(
          (entry) =>
            entry.language === language && entry.kind === "version_string",
        ).length,
        language,
      ).toBe(language === "nim" ? 0 : 1);
  });

  it("gives every marker a unique id in its own language", () => {
    const seen = new Set<string>();
    for (const entry of TOOLCHAIN_MARKERS) {
      expect(seen.has(entry.id), entry.id).toBe(false);
      seen.add(entry.id);
      expect(entry.id.startsWith(`${entry.language}.`), entry.id).toBe(true);
    }
  });
});

describe("Fortran marker matching", () => {
  it("matches gfortran runtime and module names as ELF and Mach-O spell them", () => {
    expect(ids("_gfortran_st_write")).toEqual(["fortran.gfortran_runtime"]);
    // Mach-O adds one underscore to every C name.
    expect(ids("__gfortran_st_write")).toEqual(["fortran.gfortran_runtime"]);
    expect(ids("__geometry_MOD_circle_area")).toEqual([
      "fortran.gfortran_module",
    ]);
    expect(ids("___geometry_MOD___vtab_geometry_Circle")).toEqual([
      "fortran.gfortran_module",
    ]);
    expect(ids("_MAIN__")).toEqual(["fortran.main_program"]);
  });

  it("matches gfortran runtime text, library names and check messages", () => {
    for (const [value, id] of [
      ["libgfortran.so.5", "fortran.gfortran_library"],
      ["@rpath/libgfortran.5.dylib", "fortran.gfortran_library"],
      ["libgfortran-5.dll", "fortran.gfortran_library"],
      ["Fortran runtime error: ", "fortran.gfortran_runtime_message"],
      ["GFORTRAN_UNBUFFERED_ALL", "fortran.gfortran_environment"],
      ["At line 38 of file ../src/hello.f90", "fortran.gfortran_check_message"],
      ["At line %d of file %s", "fortran.gfortran_check_message"],
      [
        "In file '../src/hello.f90', around line 36",
        "fortran.gfortran_check_message",
      ],
      [
        "Index '%ld' of dimension 1 of array 'a' above upper bound of %ld",
        "fortran.gfortran_check_message",
      ],
      ["/work/src/solver.f90", "fortran.source_path"],
      ["hello.f90", "fortran.source_path"],
      ["/build/lapack/SRC/dgesv.f", "fortran.source_path"],
    ] as const)
      expect(ids(value), value).toEqual([id]);
  });

  it("matches Intel Fortran and LLVM Flang runtime names", () => {
    for (const [value, id] of [
      ["for_write_seq_lis", "fortran.intel_runtime"],
      ["_for_rtl_init_", "fortran.intel_runtime"],
      ["libifcoremd.dll", "fortran.intel_library"],
      ["libifcore.so.5", "fortran.intel_library"],
      [
        "forrtl: severe (174): SIGSEGV, segmentation fault occurred",
        "fortran.intel_forrtl",
      ],
      ["geometry_mp_circle_area_", "fortran.intel_module"],
      ["GEOMETRY_mp_CIRCLE_AREA", "fortran.intel_module"],
      ["_FortranAioBeginExternalListOutput", "fortran.flang_runtime"],
      ["__FortranAProgramStart", "fortran.flang_runtime"],
      ["_QQmain", "fortran.flang_main"],
      ["__QQmain", "fortran.flang_main"],
      ["_QMgeometryPcircle_area", "fortran.flang_module"],
    ] as const)
      expect(ids(value), value).toEqual([id]);
  });

  it("reads the version a gfortran, Intel or Flang producer states", () => {
    for (const [value, version] of [
      ["GNU Fortran2008 15.2.0 -fPIC -mtune=core2 -g -O2", "15.2.0"],
      [
        "Intel(R) Fortran Intel(R) 64 Compiler Classic for applications running on Intel(R) 64, Version 2021.10.0 Build 20230609_000000",
        "2021.10.0",
      ],
      ["flang version 19.1.7", "19.1.7"],
    ] as const)
      expect(matchToolchainMarkers(value), value).toMatchObject([
        { marker: { id: "fortran.producer" }, version },
      ]);
  });

  it("keeps no version a scan may have cut off inside an unterminated run", () => {
    // A scan stopping inside each producer's version leaves a shorter number
    // that still matches; only a version followed by text already read stands.
    for (const value of [
      "GNU Fortran2008 15.2",
      // The cut can also fall just after a separator inside the version.
      "GNU Fortran2008 15.2.",
      "Intel(R) Fortran Intel(R) 64 Compiler Classic for applications running on Intel(R) 64, Version 2021.10.",
      "Digital Mars D v2.106.0-",
      "Intel(R) Fortran Intel(R) 64 Compiler Classic for applications running on Intel(R) 64, Version 2021.10",
      // 19.1.7 may be the start of 19.1.70 or 19.1.7-rc1.
      "flang version 19.1.7",
      "Digital Mars D v2.106.0-bet",
      "The Glorious Glasgow Haskell Compilation System, version 9.4",
    ])
      expect(matchToolchainMarkers(value, false), value).toMatchObject([
        { version: null },
      ]);
    for (const [value, version] of [
      ["GNU Fortran2008 15.2.0 -fPIC", "15.2.0"],
      [
        "Intel(R) Fortran Intel(R) 64 Compiler Classic for applications running on Intel(R) 64, Version 2021.10.0 Build",
        "2021.10.0",
      ],
      ["flang version 19.1.7 (https", "19.1.7"],
    ] as const)
      expect(matchToolchainMarkers(value, false), value).toMatchObject([
        { marker: { id: "fortran.producer" }, version },
      ]);
    expect(matchToolchainMarkers("flang version 19.1.7")).toMatchObject([
      { version: "19.1.7" },
    ]);
  });

  it("rejects long repeated-separator near misses in linear time", () => {
    // Each string fills the 4096-byte match cap and fails only at its last
    // character, so a pattern that retries every separator does quadratic work.
    const nearMiss = (unit: string, lead = "") =>
      `${lead}${unit.repeat(Math.ceil(4096 / unit.length))}`.slice(0, 4095) +
      "!";
    const values = [
      nearMiss("a_mp_"),
      nearMiss("A_mp_"),
      nearMiss("a_MOD_", "__"),
      nearMiss("aPa", "_QM"),
      nearMiss("/a.f"),
      nearMiss("a."),
      nearMiss("Version 1 ", "Intel(R) Fortran "),
      nearMiss("a'", "In file '"),
    ];
    const started = performance.now();
    for (let round = 0; round < 64; round += 1)
      for (const value of values) expect(ids(value)).toEqual([]);
    // About 2 ms when linear; the quadratic intel_module pattern took over 200 ms.
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("does not match near misses or names other toolchains use", () => {
    for (const value of [
      "gfortran_st_write",
      "_gfortran_",
      "__MOD_x",
      "MAIN_",
      "MAIN___",
      "format_for_each",
      "for_each",
      "libgfortran",
      "_QQmainx",
      "printf %.f",
      "x.f",
      // Bare short-extension names that real C and Rust images held by chance.
      "Ra.f",
      "f4f9f.f",
      "legacy.F",
      "/tmp/1x.f",
      "readme.md",
      "GCC: (GNU) 15.2.0",
      "GNU C17 15.2.0 -O2",
      "Fortran",
    ])
      expect(ids(value), value).toEqual([]);
  });
});

describe("toolchain verdicts", () => {
  it("reports unknown with no markers", () => {
    expect(classifyToolchainMarkers([])).toMatchObject({
      candidates: [],
      verdict: {
        status: "unknown",
        language: null,
        unknown_reason: "no_markers",
      },
    });
  });

  it("needs two distinct markers, one strong", () => {
    expect(
      classifyToolchainMarkers([marker("nim.NimMain")]).verdict,
    ).toMatchObject({
      status: "unknown",
      unknown_reason: "insufficient_markers",
    });
    expect(
      classifyToolchainMarkers([
        marker("nim.unhandled_exception"),
        marker("nim.stdlib_path"),
      ]).verdict,
    ).toMatchObject({
      status: "unknown",
      unknown_reason: "insufficient_markers",
    });
    expect(
      classifyToolchainMarkers([
        marker("nim.NimMain"),
        marker("nim.stdlib_path"),
      ]).verdict,
    ).toMatchObject({
      status: "identified",
      language: "nim",
      confidence: "medium",
      version: null,
    });
    expect(
      classifyToolchainMarkers([
        marker("nim.NimMain"),
        marker("nim.nil_access"),
      ]).verdict,
    ).toMatchObject({ language: "nim", confidence: "high" });
  });

  it("keeps conflicting toolchains unknown and lists both candidates", () => {
    const result = classifyToolchainMarkers([
      marker("nim.NimMain"),
      marker("nim.nil_access"),
      marker("ocaml.caml_startup"),
      marker("ocaml.OCAMLRUNPARAM"),
    ]);
    expect(result.verdict).toMatchObject({
      status: "unknown",
      unknown_reason: "conflicting_markers",
      language: null,
    });
    expect(result.candidates.map((candidate) => candidate.language)).toEqual([
      "nim",
      "ocaml",
    ]);
  });

  it("does not let an unsupported language's weak marker conflict", () => {
    expect(
      classifyToolchainMarkers([
        marker("zig.std_builtin"),
        marker("zig.unwrap_error"),
        marker("haskell.rts_options"),
      ]).verdict,
    ).toMatchObject({ status: "identified", language: "zig" });
  });

  it("identifies a stripped gfortran image from imports and check text", () => {
    expect(
      classifyToolchainMarkers([
        marker("fortran.gfortran_runtime"),
        marker("fortran.gfortran_check_message"),
        marker("fortran.source_path"),
      ]).verdict,
    ).toMatchObject({
      status: "identified",
      language: "fortran",
      confidence: "high",
      version: null,
    });
    // A Fortran source name and MAIN__ alone are not enough.
    expect(
      classifyToolchainMarkers([
        marker("fortran.main_program"),
        marker("fortran.source_path"),
      ]).verdict,
    ).toMatchObject({
      status: "unknown",
      unknown_reason: "insufficient_markers",
    });
  });

  it("reports a version only when the markers agree on one", () => {
    expect(
      classifyToolchainMarkers([
        marker("zig.std_builtin"),
        marker("zig.producer", ["0.13.0"]),
      ]).verdict.version,
    ).toBe("0.13.0");
    const split = classifyToolchainMarkers([
      marker("zig.std_builtin"),
      marker("zig.producer", ["0.12.0", "0.13.0"]),
    ]);
    expect(split.verdict).toMatchObject({ language: "zig", version: null });
    expect(split.candidates[0]?.versions).toEqual(["0.12.0", "0.13.0"]);
    expect(split.verdict.basis).toContain("2 different versions");
  });
});
