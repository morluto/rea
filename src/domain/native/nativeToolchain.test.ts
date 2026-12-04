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
    for (const language of ["nim", "zig", "haskell", "ocaml", "d"])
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
