import { appendToMapList } from "../appendToMapList.js";
import { z } from "zod";
import { coverageStatusSchema } from "../coverage.js";
import {
  parameterBudgetLimit,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import {
  machoSelectionContainsRange,
  machoSliceArchitectureSchema,
  machoTargetSelectionSchema,
  selectedSliceAgreesWithReport,
} from "../apple/machoTargetSelection.js";
import { BINARY_ARCHITECTURES } from "../binaryTargetTypes.js";
import { digestSchema } from "../digests.js";
import {
  absoluteLocalPathStringSchema,
  localPathStringSchema,
} from "../localPath.js";
import { maxStructureBytesSchema } from "./nativeStructureBudget.js";

/** Hard ceiling on the caller-selected input read budget. */
export const MAX_IDENTIFY_NATIVE_TOOLCHAIN_FILE_BYTES = 536_870_912;

/** `max_file_bytes`: the largest stable artifact this call admits. */
export const NATIVE_TOOLCHAIN_FILE_BYTES = {
  minimum: 64,
  maximum: MAX_IDENTIFY_NATIVE_TOOLCHAIN_FILE_BYTES,
  default_value: MAX_IDENTIFY_NATIVE_TOOLCHAIN_FILE_BYTES,
  unit: "bytes",
} as const satisfies ParameterBudget;

/**
 * `max_scan_bytes`: total image bytes searched for markers, counted in scan
 * order (sections without instructions, bytes outside sections, then
 * instruction sections). Unscanned bytes make coverage partial.
 */
export const NATIVE_TOOLCHAIN_SCAN_BYTES = {
  minimum: 4096,
  maximum: MAX_IDENTIFY_NATIVE_TOOLCHAIN_FILE_BYTES,
  default_value: 67_108_864,
  unit: "bytes",
} as const satisfies ParameterBudget;

/**
 * JSON bytes of distinct stated versions one scan may keep, across all markers.
 * A compiler states one version; the scan stops before a string that would pass
 * the effective value, so every version it reports is kept.
 */
export const NATIVE_TOOLCHAIN_VERSION_BYTES = {
  minimum: 1024,
  maximum: 16 * 1024 * 1024,
  default_value: 64 * 1024,
  unit: "bytes",
} as const satisfies ParameterBudget;

/** The control that stopped a partial search. */
export const TOOLCHAIN_SCAN_STOPS = [
  "max_scan_bytes",
  "max_version_bytes",
] as const;

/** The `max_file_bytes` control that refused an image. */
export const nativeToolchainFileLimit = (effectiveValue: number) =>
  parameterBudgetLimit(
    "max_file_bytes",
    NATIVE_TOOLCHAIN_FILE_BYTES,
    effectiveValue,
  );

/** Shortest printable run treated as a string. */
export const MIN_TOOLCHAIN_STRING_BYTES = 4;
/** Bytes of one printable run that are matched; a longer run is matched on this prefix only. */
export const MAX_TOOLCHAIN_STRING_BYTES = 4096;
/** Locations retained per marker; `occurrences` still counts every match. */
export const MAX_TOOLCHAIN_MARKER_LOCATIONS = 4;
/** JSON bytes one stated version adds to a version list, comma included. */
export const toolchainVersionBytes = (version: string): number =>
  JSON.stringify(version).length + 1;

/** JSON bytes of every distinct version a report's markers state. */
export const reportedToolchainVersionBytes = (
  markers: readonly Pick<NativeToolchainMarker, "versions">[],
): number =>
  markers.reduce(
    (total, marker) =>
      marker.versions.reduce(
        (sum, version) => sum + toolchainVersionBytes(version),
        total,
      ),
    0,
  );
/** Characters of matched text retained per location. */
export const MAX_TOOLCHAIN_MARKER_TEXT = 160;

export const NATIVE_TOOLCHAIN_LANGUAGES = [
  "nim",
  "zig",
  "haskell",
  "ocaml",
  "d",
  "fortran",
] as const;
export type NativeToolchainLanguage =
  (typeof NATIVE_TOOLCHAIN_LANGUAGES)[number];

/** What a matched marker is, independent of where it was found. */
export const TOOLCHAIN_MARKER_KINDS = [
  "runtime_symbol",
  "mangled_symbol",
  "runtime_string",
  "source_path",
  "version_string",
] as const;
export type ToolchainMarkerKind = (typeof TOOLCHAIN_MARKER_KINDS)[number];

/**
 * `strong`: a name or text the listed runtime defines and that other
 * toolchains are not known to emit. `weak`: consistent with the runtime but
 * plausible elsewhere, so it only supports a strong marker.
 */
export const TOOLCHAIN_MARKER_STRENGTHS = ["strong", "weak"] as const;
export type ToolchainMarkerStrength =
  (typeof TOOLCHAIN_MARKER_STRENGTHS)[number];

type MarkerMatch =
  | { readonly kind: "exact"; readonly text: string }
  | { readonly kind: "prefix"; readonly text: string }
  | { readonly kind: "contains"; readonly text: string }
  | { readonly kind: "pattern"; readonly pattern: RegExp };

export interface ToolchainMarkerDefinition {
  readonly id: string;
  readonly language: NativeToolchainLanguage;
  readonly kind: ToolchainMarkerKind;
  readonly strength: ToolchainMarkerStrength;
  readonly match: MarkerMatch;
  /** A version-bearing pattern's first capture group is the stated version. */
  readonly description: string;
}

const toolchainMarker = (
  id: string,
  language: NativeToolchainLanguage,
  strength: ToolchainMarkerStrength,
  match: MarkerMatch,
  description: string,
  kind: ToolchainMarkerKind = "runtime_symbol",
): ToolchainMarkerDefinition => ({
  id,
  language,
  kind,
  strength,
  match,
  description,
});

const exact = (value: string): MarkerMatch => ({ kind: "exact", text: value });
const prefix = (value: string): MarkerMatch => ({
  kind: "prefix",
  text: value,
});
const contains = (value: string): MarkerMatch => ({
  kind: "contains",
  text: value,
});
/**
 * A pattern that must match the whole stored string ends its source in `$`;
 * matchToolchainMarkers skips it for a run the scan cut short.
 */
const pattern = (value: RegExp): MarkerMatch => ({
  kind: "pattern",
  pattern: value,
});

/**
 * The single owner of toolchain markers. Symbol markers match a whole string
 * with or without one leading underscore (Mach-O and 32-bit Windows C names).
 */
export const TOOLCHAIN_MARKERS: readonly ToolchainMarkerDefinition[] = [
  toolchainMarker(
    "nim.NimMain",
    "nim",
    "strong",
    exact("NimMain"),
    "Nim generated entry point NimMain",
  ),
  toolchainMarker(
    "nim.NimMainModule",
    "nim",
    "strong",
    exact("NimMainModule"),
    "Nim generated main-module initializer NimMainModule",
  ),
  toolchainMarker(
    "nim.nimGC",
    "nim",
    "strong",
    prefix("nimGC_"),
    "Nim runtime GC entry point (nimGC_*)",
  ),
  toolchainMarker(
    "nim.nil_access",
    "nim",
    "strong",
    contains("Illegal storage access. (Attempt to read from nil?)"),
    "Nim runtime segmentation-fault message",
    "runtime_string",
  ),
  toolchainMarker(
    "nim.unhandled_exception",
    "nim",
    "weak",
    contains("Error: unhandled exception: "),
    "Nim runtime unhandled-exception message prefix",
    "runtime_string",
  ),
  toolchainMarker(
    "nim.stdlib_path",
    "nim",
    "weak",
    pattern(/(?:^|[\\/])(?:system|fatal|excpt|chcks)\.nim$/),
    "Nim system library source file name",
    "source_path",
  ),
  toolchainMarker(
    "zig.std_builtin",
    "zig",
    "strong",
    prefix("std.builtin."),
    "Zig std.builtin symbol",
  ),
  toolchainMarker(
    "zig.start",
    "zig",
    "strong",
    pattern(/^start\.(?:posixCallMainAndExit|callMain\w*|main)$/),
    "Zig start.zig entry symbol",
  ),
  toolchainMarker(
    "zig.std_symbol",
    "zig",
    "weak",
    pattern(/^std\.[a-z_]+\.[A-Za-z_][\w.]*$/),
    "Zig std library qualified symbol name",
  ),
  toolchainMarker(
    "zig.unwrap_error",
    "zig",
    "strong",
    exact("attempt to unwrap error"),
    "Zig safety-check panic message",
    "runtime_string",
  ),
  toolchainMarker(
    "zig.cast_truncated",
    "zig",
    "strong",
    exact("integer cast truncated bits"),
    "Zig safety-check panic message",
    "runtime_string",
  ),
  toolchainMarker(
    "zig.unreachable",
    "zig",
    "weak",
    exact("reached unreachable code"),
    "Zig safety-check panic message",
    "runtime_string",
  ),
  toolchainMarker(
    "zig.null_value",
    "zig",
    "weak",
    exact("attempt to use null value"),
    "Zig safety-check panic message",
    "runtime_string",
  ),
  toolchainMarker(
    "zig.producer",
    "zig",
    "strong",
    pattern(/^zig (\d+\.\d+\.\d+(?:-[0-9A-Za-z.+]+)?)$/),
    "Zig compiler producer string stating its version",
    "version_string",
  ),
  toolchainMarker(
    "haskell.hs_init",
    "haskell",
    "strong",
    exact("hs_init"),
    "GHC runtime system entry point hs_init",
  ),
  toolchainMarker(
    "haskell.hs_main",
    "haskell",
    "strong",
    exact("hs_main"),
    "GHC runtime system entry point hs_main",
  ),
  toolchainMarker(
    "haskell.z_encoded",
    "haskell",
    "strong",
    pattern(/^(?:ghczmprim|ghczminternal|base)_GHCzi\w+$/),
    "GHC z-encoded symbol from ghc-prim, ghc-internal or base",
    "mangled_symbol",
  ),
  toolchainMarker(
    "haskell.stg",
    "haskell",
    "weak",
    pattern(/^stg_\w+$/),
    "GHC STG machine symbol (stg_*)",
  ),
  toolchainMarker(
    "haskell.GHCRTS",
    "haskell",
    "strong",
    exact("GHCRTS"),
    "GHC runtime options environment variable name",
    "runtime_string",
  ),
  toolchainMarker(
    "haskell.rts_options",
    "haskell",
    "weak",
    contains("+RTS"),
    "GHC runtime option delimiter text",
    "runtime_string",
  ),
  toolchainMarker(
    "haskell.producer",
    "haskell",
    "strong",
    pattern(
      /^The Glorious Glasgow Haskell Compilation System,? (?:version )?(\d+(?:\.\d+)+)/,
    ),
    "GHC producer string stating its version",
    "version_string",
  ),
  toolchainMarker(
    "ocaml.caml_main",
    "ocaml",
    "strong",
    exact("caml_main"),
    "OCaml runtime entry point caml_main",
  ),
  toolchainMarker(
    "ocaml.caml_startup",
    "ocaml",
    "strong",
    exact("caml_startup"),
    "OCaml runtime entry point caml_startup",
  ),
  toolchainMarker(
    "ocaml.caml_start_program",
    "ocaml",
    "strong",
    exact("caml_start_program"),
    "OCaml native runtime caml_start_program",
  ),
  toolchainMarker(
    "ocaml.stdlib",
    "ocaml",
    "strong",
    pattern(/^camlStdlib(?:__|\$|\.)\w/),
    "OCaml standard library module symbol (camlStdlib*)",
    "mangled_symbol",
  ),
  toolchainMarker(
    "ocaml.caml_symbol",
    "ocaml",
    "weak",
    pattern(/^caml_[a-z]\w+$/),
    "OCaml runtime symbol (caml_*)",
  ),
  toolchainMarker(
    "ocaml.OCAMLRUNPARAM",
    "ocaml",
    "strong",
    exact("OCAMLRUNPARAM"),
    "OCaml runtime parameters environment variable name",
    "runtime_string",
  ),
  toolchainMarker(
    "ocaml.fatal_exception",
    "ocaml",
    "weak",
    contains("Fatal error: exception "),
    "OCaml runtime uncaught-exception message prefix",
    "runtime_string",
  ),
  toolchainMarker(
    "ocaml.runtime_version",
    "ocaml",
    "strong",
    pattern(
      /The OCaml runtime, version (\d+\.\d+(?:\.\d+)?(?:[~+][\w.+~-]*)?)/,
    ),
    "OCaml runtime banner stating its version",
    "version_string",
  ),
  toolchainMarker(
    "d._d_run_main",
    "d",
    "strong",
    exact("_d_run_main"),
    "D runtime entry point _d_run_main",
  ),
  toolchainMarker(
    "d._Dmain",
    "d",
    "strong",
    exact("_Dmain"),
    "D program main symbol _Dmain",
  ),
  toolchainMarker(
    "d.druntime_symbol",
    "d",
    "strong",
    pattern(/^_D4core\d+\w/),
    "D-mangled druntime (core.*) symbol",
    "mangled_symbol",
  ),
  toolchainMarker(
    "d.phobos_symbol",
    "d",
    "strong",
    pattern(/^_D3std\d+\w/),
    "D-mangled Phobos (std.*) symbol",
    "mangled_symbol",
  ),
  toolchainMarker(
    "d.mangled",
    "d",
    "weak",
    pattern(/^(?=.{8})_D\d+[A-Za-z_]\w*$/),
    "D-mangled symbol (_D<length><name>)",
    "mangled_symbol",
  ),
  toolchainMarker(
    "d.drt_option",
    "d",
    "strong",
    contains("--DRT-"),
    "druntime command-line option prefix",
    "runtime_string",
  ),
  toolchainMarker(
    "d.core_exception",
    "d",
    "strong",
    pattern(/^core\.exception\.[A-Z]\w*Error$/),
    "druntime core.exception class name",
    "runtime_string",
  ),
  toolchainMarker(
    "d.runtime_path",
    "d",
    "weak",
    pattern(/(?:^|[\\/])(?:core|std)[\\/][\w\\/]+\.d$/),
    "druntime or Phobos source path",
    "source_path",
  ),
  toolchainMarker(
    "d.producer",
    "d",
    "strong",
    pattern(
      /^(?:LDC (\d+\.\d+\.\d+\S*)|Digital Mars D v(\d+\.\d+\.\d+\S*)|GNU D (\d+\.\d+\.\d+))/,
    ),
    "LDC, DMD or GDC producer string stating its version",
    "version_string",
  ),
  // Fortran markers name the compiler in their id: gfortran (GCC), Intel
  // (ifort and ifx share one runtime) and LLVM Flang. A program that links a
  // Fortran library, such as an OpenBLAS LAPACK build, carries its markers.
  toolchainMarker(
    "fortran.gfortran_runtime",
    "fortran",
    "strong",
    pattern(/^_gfortran_[a-z]\w*$/),
    "gfortran runtime library (libgfortran) symbol (_gfortran_*)",
  ),
  toolchainMarker(
    "fortran.gfortran_module",
    "fortran",
    "strong",
    pattern(/^__[a-z][a-z0-9_$]*_MOD_\w+$/),
    "gfortran module procedure or data symbol (__<module>_MOD_<name>)",
    "mangled_symbol",
  ),
  toolchainMarker(
    "fortran.gfortran_library",
    "fortran",
    "strong",
    pattern(
      /(?:^|[\\/])(?:lib|cyg)gfortran(?:[-.]\d+)*\.(?:so(?:\.\d+)*|dylib|dll)$/,
    ),
    "gfortran runtime library name (libgfortran)",
    "runtime_string",
  ),
  toolchainMarker(
    "fortran.gfortran_runtime_message",
    "fortran",
    "strong",
    pattern(/Fortran runtime (?:error|warning): /),
    "libgfortran runtime error or warning message prefix",
    "runtime_string",
  ),
  toolchainMarker(
    "fortran.gfortran_environment",
    "fortran",
    "strong",
    pattern(/^GFORTRAN_[A-Z][A-Z_]*$/),
    "libgfortran runtime environment variable name (GFORTRAN_*)",
    "runtime_string",
  ),
  toolchainMarker(
    "fortran.gfortran_check_message",
    "fortran",
    "strong",
    // Every alternative is a prefix, so a run the scan cut short matches as
    // the whole stored string does. A path may contain an apostrophe; the
    // anchored .+ backtracks once across the string, so it stays linear.
    pattern(
      /^(?:At line (?:\d+|%d) of file |In file '.+', around line \d|Index '%ld' of dimension \d+ of array ')/,
    ),
    "gfortran source-location or array-bounds runtime check message",
    "runtime_string",
  ),
  toolchainMarker(
    "fortran.intel_runtime",
    "fortran",
    "strong",
    pattern(
      /^for_(?:rtl_init_|rtl_finish_|set_reentrancy|set_fpe_|(?:write|read)_seq_(?:lis|fmt)(?:_xmit)?|stop_core\w*|(?:de)?alloc_allocatable\w*|cpystr|concat|emit_diagnostic|check_mult_overflow(?:64)?)$/,
    ),
    "Intel Fortran runtime library (libifcore) entry point (for_*)",
  ),
  toolchainMarker(
    "fortran.intel_library",
    "fortran",
    "strong",
    pattern(
      /(?:^|[\\/])lib(?:ifcore(?:mt|md|mdd)?|ifport(?:md)?)(?:\.so(?:\.\d+)*|\.dylib|\.dll|\.a|\.lib)$/i,
    ),
    "Intel Fortran runtime library name (libifcore, libifport)",
    "runtime_string",
  ),
  toolchainMarker(
    "fortran.intel_forrtl",
    "fortran",
    "strong",
    contains("forrtl: "),
    "Intel Fortran runtime message prefix (forrtl:)",
    "runtime_string",
  ),
  toolchainMarker(
    "fortran.intel_module",
    "fortran",
    "weak",
    // The lowercase form checks the character set and the trailing underscore
    // in one anchored pass, then takes the first _mp_: trying every _mp_ as the
    // module end backtracks quadratically on a long near miss. The source still
    // ends in $, which marks the pattern as needing the whole string.
    pattern(
      /^(?:(?=[a-z][a-z0-9_$]*_$)[a-z][a-z0-9_$]*?_mp_[a-z][a-z0-9_$]*|[A-Z][A-Z0-9_$]*_mp_[A-Z][A-Z0-9_$]*)$/,
    ),
    "Intel Fortran module procedure symbol (<module>_mp_<name>)",
    "mangled_symbol",
  ),
  toolchainMarker(
    "fortran.flang_runtime",
    "fortran",
    "strong",
    pattern(/^_FortranA[A-Za-z]\w*$/),
    "LLVM Flang runtime API symbol (_FortranA*)",
  ),
  toolchainMarker(
    "fortran.flang_main",
    "fortran",
    "strong",
    exact("_QQmain"),
    "LLVM Flang main program symbol _QQmain",
    "mangled_symbol",
  ),
  toolchainMarker(
    "fortran.flang_module",
    "fortran",
    "weak",
    pattern(/^_QM[a-z][a-z0-9_$]*P[a-z][a-z0-9_$]*$/),
    "LLVM Flang module procedure symbol (_QM<module>P<name>)",
    "mangled_symbol",
  ),
  toolchainMarker(
    "fortran.main_program",
    "fortran",
    "weak",
    exact("MAIN__"),
    "Fortran main program symbol MAIN__ (gfortran, Intel)",
  ),
  toolchainMarker(
    "fortran.source_path",
    "fortran",
    "weak",
    pattern(
      /(?:[\\/][A-Za-z_][\w.+-]*\.(?:f|for|ftn|fpp|F|FOR|FTN|FPP)|(?:^|[\\/])[A-Za-z_][\w.+-]*\.(?:f77|f90|f95|f03|f08|F77|F90|F95|F03|F08))$/,
    ),
    // A bare short-extension name such as Ra.f is common in random bytes.
    "Fortran source path (.f90-style name, or a .f/.for path with a directory)",
    "source_path",
  ),
  toolchainMarker(
    "fortran.producer",
    "fortran",
    "strong",
    pattern(
      /^(?:GNU Fortran\d* (\d+\.\d+(?:\.\d+)?)|Intel\(R\) Fortran .*?Version (\d+(?:\.\d+)+)|flang(?:-new)? version (\d+\.\d+\.\d+\S*))/,
    ),
    "gfortran (GNU Fortran), Intel Fortran or LLVM Flang producer string stating its version",
    "version_string",
  ),
];

/**
 * A character no stated version continues with: digits, letters, `.`, `-`,
 * `+` and `_` may all extend one (`15.2.0`, `2.106.0-beta`, `19.1.7+rc`).
 */
const VERSION_END = /[^\w.+-]/;

/** One retained match of a marker inside a candidate string. */
export interface ToolchainMarkerHit {
  readonly marker: ToolchainMarkerDefinition;
  /** Version stated by a version-bearing marker, else null. */
  readonly version: string | null;
}

const MARKERS_BY_EXACT = new Map<string, ToolchainMarkerDefinition[]>();
const OTHER_MARKERS: ToolchainMarkerDefinition[] = [];
for (const marker of TOOLCHAIN_MARKERS) {
  if (marker.match.kind === "exact")
    appendToMapList(MARKERS_BY_EXACT, marker.match.text, marker);
  else OTHER_MARKERS.push(marker);
}

const isSymbolKind = (kind: ToolchainMarkerKind): boolean =>
  kind === "runtime_symbol" || kind === "mangled_symbol";

const matchOne = (
  marker: ToolchainMarkerDefinition,
  value: string,
): RegExpExecArray | true | null => {
  switch (marker.match.kind) {
    case "exact":
      return value === marker.match.text ? true : null;
    case "prefix":
      return value.startsWith(marker.match.text) ? true : null;
    case "contains":
      return value.includes(marker.match.text) ? true : null;
    case "pattern":
      return marker.match.pattern.exec(value);
  }
};

/**
 * The markers one string satisfies, at most one per language. A symbol marker
 * also matches the string without one leading underscore; text markers match
 * the string as stored.
 */
export const matchToolchainMarkers = (
  value: string,
  terminated = true,
): readonly ToolchainMarkerHit[] => {
  const hits: ToolchainMarkerHit[] = [];
  const unprefixed = value.startsWith("_") ? value.slice(1) : null;
  const seen = new Set<string>();
  const add = (marker: ToolchainMarkerDefinition, version: string | null) => {
    if (seen.has(marker.id)) return;
    seen.add(marker.id);
    hits.push({ marker, version });
  };
  // A run cut by the scan budget or the string cap is only a prefix of the
  // stored string: exact and end-anchored matches need end-of-string proof.
  const endAnchored = (marker: ToolchainMarkerDefinition): boolean =>
    marker.match.kind === "exact" ||
    (marker.match.kind === "pattern" &&
      marker.match.pattern.source.endsWith("$"));
  if (terminated) {
    for (const marker of MARKERS_BY_EXACT.get(value) ?? []) add(marker, null);
    if (unprefixed !== null)
      for (const marker of MARKERS_BY_EXACT.get(unprefixed) ?? [])
        if (isSymbolKind(marker.kind)) add(marker, null);
  }
  for (const marker of OTHER_MARKERS) {
    if (!terminated && endAnchored(marker)) continue;
    const candidates =
      unprefixed !== null && isSymbolKind(marker.kind)
        ? [value, unprefixed]
        : [value];
    for (const candidate of candidates) {
      const found = matchOne(marker, candidate);
      if (found === null) continue;
      // On an unterminated run the scan may have stopped inside the version:
      // keep the marker, and keep its version only when a character that
      // cannot continue a version token was read after the match.
      const version =
        found === true ||
        (!terminated &&
          !VERSION_END.test(candidate.slice(found.index + found[0].length)))
          ? null
          : (found.slice(1).find((group) => group !== undefined) ?? null);
      add(marker, marker.kind === "version_string" ? version : null);
      break;
    }
  }
  // One string is one observation: per language it counts as its first strong
  // marker, else its first weak one, so a name such as caml_main is not also
  // counted as the generic caml_* marker.
  return NATIVE_TOOLCHAIN_LANGUAGES.flatMap((language) => {
    const own = hits.filter((hit) => hit.marker.language === language);
    const chosen =
      own.find((hit) => hit.marker.strength === "strong") ?? own[0];
    return chosen === undefined ? [] : [chosen];
  });
};

const safeInt = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** One explicit-file toolchain identification. */
export const identifyNativeToolchainInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute filesystem path to an ELF, PE, or Mach-O image",
  ),
  architecture: machoSliceArchitectureSchema
    .exactOptional()
    .describe(
      "Slice to read from a universal Mach-O, by CPU family; arm64e and arm64e.x1 read only a slice of that subtype, as lipo -thin does. Required for universal files and rejected for every other image.",
    ),
  max_structure_bytes: maxStructureBytesSchema,
  max_file_bytes: parameterBudgetSchema(NATIVE_TOOLCHAIN_FILE_BYTES).describe(
    "Largest stable artifact to admit, in bytes (default 512 MiB). Only max_scan_bytes of the image are searched",
  ),
  max_scan_bytes: parameterBudgetSchema(NATIVE_TOOLCHAIN_SCAN_BYTES).describe(
    "Total image bytes searched for markers (default 64 MiB), counted in scan order: sections without instructions first, then bytes outside sections, then instruction sections. It is not a file-offset window; when it stops the search, coverage is partial",
  ),
  max_version_bytes: parameterBudgetSchema(
    NATIVE_TOOLCHAIN_VERSION_BYTES,
  ).describe(
    "JSON bytes of distinct stated versions kept across all markers (default 64 KiB). A compiler states one version; when the next string would pass this, the search stops there and coverage is partial",
  ),
});
export type IdentifyNativeToolchainInput = z.infer<
  typeof identifyNativeToolchainInputSchema
>;

const locationSchema = z.strictObject({
  /** Artifact file offset of the matched string. */
  offset: safeInt,
  /** Containing section name, or null outside every named section (including sections whose name table is unavailable). */
  section: z.string().nullable(),
  /** Containing Mach-O segment when no section holds the string, such as __LINKEDIT symbol strings. */
  segment: z.string().nullable(),
  text: z.string().min(1).max(MAX_TOOLCHAIN_MARKER_TEXT),
  text_truncated: z.boolean(),
});

const markerSchema = z.strictObject({
  id: z.string().min(1),
  language: z.enum(NATIVE_TOOLCHAIN_LANGUAGES),
  kind: z.enum(TOOLCHAIN_MARKER_KINDS),
  strength: z.enum(TOOLCHAIN_MARKER_STRENGTHS),
  description: z.string().min(1),
  occurrences: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  locations: z.array(locationSchema).min(1).max(MAX_TOOLCHAIN_MARKER_LOCATIONS),
  /** Every distinct version this marker states, in scan order. */
  versions: z.array(z.string().min(1)),
});

const candidateSchema = z.strictObject({
  language: z.enum(NATIVE_TOOLCHAIN_LANGUAGES),
  strong_markers: z.number().int().min(0),
  weak_markers: z.number().int().min(0),
  /** At least two distinct markers, one of them strong. */
  supported: z.boolean(),
  /** Every distinct version its version marker states; each language has at most one version marker. */
  versions: z.array(z.string().min(1)),
});

export const TOOLCHAIN_UNKNOWN_REASONS = [
  "no_markers",
  "insufficient_markers",
  "conflicting_markers",
] as const;

const verdictSchema = z
  .strictObject({
    status: z.enum(["identified", "unknown"]),
    language: z.enum(NATIVE_TOOLCHAIN_LANGUAGES).nullable(),
    /** high: two or more distinct strong markers; medium: one strong and at least one more. */
    confidence: z.enum(["high", "medium"]).nullable(),
    unknown_reason: z.enum(TOOLCHAIN_UNKNOWN_REASONS).nullable(),
    /** Stated by exactly one distinct version marker value; null otherwise. */
    version: z.string().min(1).nullable(),
    basis: z.string().min(1),
  })
  .superRefine((verdict, context) => {
    const identified = verdict.status === "identified";
    if (
      identified !== (verdict.language !== null) ||
      identified !== (verdict.confidence !== null) ||
      identified === (verdict.unknown_reason !== null) ||
      (!identified && verdict.version !== null)
    )
      context.addIssue({
        code: "custom",
        message:
          "An identified verdict names a language and confidence; an unknown one names its reason and no version",
      });
  });

export const nativeToolchainSchema = z
  .strictObject({
    artifact: z.strictObject({
      path: localPathStringSchema,
      sha256: digestSchema,
      bytes: safeInt,
    }),
    format: z.enum(["elf", "pe", "macho"]),
    bits: z.union([z.literal(32), z.literal(64)]),
    byte_order: z.enum(["little", "big"]),
    architecture: z.enum(BINARY_ARCHITECTURES).nullable(),
    selected_slice: machoTargetSelectionSchema.exactOptional(),
    verdict: verdictSchema,
    candidates: z.array(candidateSchema).max(NATIVE_TOOLCHAIN_LANGUAGES.length),
    markers: z.array(markerSchema).max(TOOLCHAIN_MARKERS.length),
    coverage: z.strictObject({
      status: coverageStatusSchema.exclude(["unknown"]),
      /** Total image bytes searched, in scan order; not a file-offset window. */
      examined_bytes: safeInt,
      image_bytes: safeInt,
      strings_examined: safeInt,
      /** Printable runs longer than the matched prefix; text past it was not matched. */
      strings_truncated: safeInt,
      /** The control that stopped a partial search; null when complete. */
      stopped_by: z.enum(TOOLCHAIN_SCAN_STOPS).nullable(),
      reason: z.string().min(1).nullable(),
    }),
    limitations: z.array(z.string().min(1)).min(1),
  })
  .superRefine((report, context) => {
    const { coverage } = report;
    if (
      reportedToolchainVersionBytes(report.markers) >
      NATIVE_TOOLCHAIN_VERSION_BYTES.maximum
    )
      context.addIssue({
        code: "custom",
        path: ["markers"],
        message: `Stated versions exceed ${String(NATIVE_TOOLCHAIN_VERSION_BYTES.maximum)} JSON bytes`,
      });
    const complete = coverage.status === "complete";
    if (
      complete !== (coverage.reason === null) ||
      complete !== (coverage.stopped_by === null)
    )
      context.addIssue({
        code: "custom",
        path: ["coverage"],
        message:
          "Partial coverage requires a reason and the control that stopped it; complete coverage has neither",
      });
    if (
      coverage.examined_bytes > coverage.image_bytes ||
      (coverage.status === "complete") !==
        (coverage.examined_bytes === coverage.image_bytes)
    )
      context.addIssue({
        code: "custom",
        path: ["coverage"],
        message: "Coverage status does not match the examined bytes",
      });
    const slice = report.selected_slice;
    if (
      slice !== undefined &&
      !selectedSliceAgreesWithReport(
        slice,
        report.format,
        report.architecture ?? undefined,
      )
    )
      context.addIssue({
        code: "custom",
        path: ["selected_slice"],
        message: "Selected Mach-O slice does not agree with the report",
      });
    for (const marker of report.markers)
      for (const location of marker.locations)
        if (
          location.offset >= report.artifact.bytes ||
          (slice !== undefined &&
            !machoSelectionContainsRange(
              slice,
              report.artifact.bytes,
              location.offset,
              1,
            ))
        )
          context.addIssue({
            code: "custom",
            path: ["markers"],
            message: "Marker location is outside the inspected image",
          });
    const expected = classifyToolchainMarkers(report.markers);
    if (
      JSON.stringify(expected.candidates) !==
        JSON.stringify(report.candidates) ||
      expected.verdict.status !== report.verdict.status ||
      expected.verdict.language !== report.verdict.language ||
      expected.verdict.confidence !== report.verdict.confidence ||
      expected.verdict.unknown_reason !== report.verdict.unknown_reason ||
      expected.verdict.basis !== report.verdict.basis ||
      expected.verdict.version !== report.verdict.version
    )
      context.addIssue({
        code: "custom",
        path: ["verdict"],
        message: "Verdict does not follow from the reported markers",
      });
  });

export type NativeToolchainReport = z.infer<typeof nativeToolchainSchema>;
export type NativeToolchainMarker = NativeToolchainReport["markers"][number];
export type NativeToolchainCandidate =
  NativeToolchainReport["candidates"][number];
export type NativeToolchainVerdict = NativeToolchainReport["verdict"];

const LANGUAGE_LABELS: Readonly<Record<NativeToolchainLanguage, string>> = {
  nim: "Nim",
  zig: "Zig",
  haskell: "Haskell (GHC)",
  ocaml: "OCaml",
  d: "D",
  fortran: "Fortran",
};

const distinct = (values: readonly string[]): string[] => [...new Set(values)];

/**
 * Derive candidates and the verdict from observed markers only. A language is
 * supported by two or more distinct markers, at least one strong. More than
 * one supported language is a conflict and stays unknown.
 */
export const classifyToolchainMarkers = (
  markers: readonly Pick<
    NativeToolchainMarker,
    "id" | "language" | "strength" | "versions"
  >[],
): {
  readonly candidates: NativeToolchainCandidate[];
  readonly verdict: NativeToolchainVerdict;
} => {
  const candidates = NATIVE_TOOLCHAIN_LANGUAGES.flatMap(
    (language): NativeToolchainCandidate[] => {
      const own = markers.filter((marker) => marker.language === language);
      if (own.length === 0) return [];
      const strong = new Set(
        own.filter((m) => m.strength === "strong").map((m) => m.id),
      ).size;
      const weak = new Set(
        own.filter((m) => m.strength === "weak").map((m) => m.id),
      ).size;
      return [
        {
          language,
          strong_markers: strong,
          weak_markers: weak,
          supported: strong >= 1 && strong + weak >= 2,
          versions: distinct(own.flatMap((marker) => marker.versions)),
        },
      ];
    },
  );
  const supported = candidates.filter((candidate) => candidate.supported);
  if (supported.length === 1) {
    const [only] = supported as [NativeToolchainCandidate];
    const confidence = only.strong_markers >= 2 ? "high" : "medium";
    const stated = only.versions.length;
    return {
      candidates,
      verdict: {
        status: "identified",
        language: only.language,
        confidence,
        unknown_reason: null,
        version: stated === 1 ? only.versions[0]! : null,
        basis: `${LANGUAGE_LABELS[only.language]}: ${String(only.strong_markers)} strong and ${String(only.weak_markers)} weak distinct markers${stated > 1 ? `; markers state ${String(stated)} different versions, so none is reported` : ""}.`,
      },
    };
  }
  const conflicting = supported.length > 1;
  const noMarkers = candidates.length === 0;
  return {
    candidates,
    verdict: {
      status: "unknown",
      language: null,
      confidence: null,
      unknown_reason: conflicting
        ? "conflicting_markers"
        : noMarkers
          ? "no_markers"
          : "insufficient_markers",
      version: null,
      basis: conflicting
        ? `Markers support more than one toolchain: ${supported.map((candidate) => LANGUAGE_LABELS[candidate.language]).join(", ")}.`
        : noMarkers
          ? "No listed Nim, Zig, GHC, OCaml, D or Fortran marker was observed in the examined bytes."
          : "Observed markers are too few or too weak: a toolchain needs two distinct markers, one of them strong.",
    },
  };
};
