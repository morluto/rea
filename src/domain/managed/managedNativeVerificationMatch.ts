import { managedModuleRow } from "./managedModuleIdentity.js";
import { appendToMapList } from "../appendToMapList.js";
import { digestCanonicalValue } from "../canonicalDigest.js";
import { joinCoverageStatus } from "../coverage.js";
import type { Evidence } from "../evidence.js";
import { machoRuntimeSymbolName } from "../native/machoSymbolName.js";
import {
  MANAGED_NATIVE_PLATFORMS,
  type ManagedNativeObservationFacts,
  type ManagedNativePlatform,
} from "./managedNativeVerificationSource.js";
import {
  managedInspectionCoverage,
  type ManagedNativeBoundaryInspection,
} from "./managedArtifact.js";
import type {
  ManagedNativeVerificationResult,
  NativeSymbol,
  PinvokeVerification,
} from "./managedNativeVerificationSchemas.js";

type PinvokeImport = ManagedNativeBoundaryInspection["pinvoke_imports"][number];

export const collectNativeSymbols = (
  observations: readonly ManagedNativeObservationFacts[],
): {
  readonly symbols: readonly NativeSymbol[];
  readonly symbolIndicesByName: ReadonlyMap<string, readonly number[]>;
  readonly stdcallIndicesByEntryPoint: ReadonlyMap<string, readonly number[]>;
  readonly accepted: number;
  readonly unsupported: number;
  readonly partialExports: boolean;
  readonly exportLimitations: readonly string[];
  readonly modulePlatformsByEvidenceId: ReadonlyMap<
    string,
    ManagedNativePlatform
  >;
} => {
  const symbols: NativeSymbol[] = [];
  const symbolIndicesByName = new Map<string, number[]>();
  const stdcallIndicesByEntryPoint = new Map<string, number[]>();
  const modulePlatformsByEvidenceId = new Map<string, ManagedNativePlatform>();
  let accepted = 0;
  let unsupported = 0;
  let partialExports = false;
  const exportLimitations: string[] = [];
  for (const observation of observations) {
    modulePlatformsByEvidenceId.set(
      observation.evidence.evidence_id,
      observation.platform,
    );
    if (!observation.supported) {
      unsupported += 1;
    } else {
      accepted += 1;
      const isX86Pe =
        observation.platform === "pe" && observation.architecture === "x86";
      for (const symbol of observation.symbols) {
        const index = symbols.length;
        symbols.push(symbol);
        const name = lookupSymbolName(symbol);
        if (name === null) continue;
        appendToMapList(symbolIndicesByName, name, index);
        const entryPoint = isX86Pe ? stdcallEntryPoint(name) : undefined;
        if (entryPoint !== undefined)
          appendToMapList(stdcallIndicesByEntryPoint, entryPoint, index);
      }
      if (observation.exportCoverage !== undefined) {
        if (!observation.exportCoverage.exhaustive) partialExports = true;
        for (const limitation of observation.exportCoverage.limitations)
          exportLimitations.push(
            `Native export Evidence ${observation.evidence.evidence_id}: ${limitation}`,
          );
      }
    }
  }
  return {
    symbols,
    symbolIndicesByName,
    stdcallIndicesByEntryPoint,
    accepted,
    unsupported,
    partialExports,
    exportLimitations,
    modulePlatformsByEvidenceId,
  };
};

const lookupSymbolName = (native: NativeSymbol): string | null =>
  native.source === "macho-export"
    ? machoRuntimeSymbolName(native.name)
    : native.name;

const stdcallEntryPoint = (name: string): string | undefined =>
  /^_(.+)@\d+$/su.exec(name)?.[1];

const isExportInventory = (native: NativeSymbol): boolean =>
  native.source === "macho-export" || native.source === "native-export";

type ModuleCompatibility = "match" | "mismatch" | "unknown";

const moduleFilename = (
  value: string,
  caseSensitive: boolean,
  platform: ManagedNativePlatform,
): string => {
  const separators =
    platform === "elf" || platform === "mach-o" ? /\//u : /[\\/]/u;
  const filename = value.split(separators).at(-1) ?? value;
  return caseSensitive ? filename : filename.toLowerCase();
};

const isAbsoluteModulePath = (
  value: string,
  platform: ManagedNativePlatform,
): boolean =>
  value.startsWith("/") ||
  (platform === "pe" &&
    (/^[a-z]:[\\/]/iu.test(value) || value.startsWith("\\\\")));

const hasModulePathSeparator = (
  value: string,
  platform: ManagedNativePlatform,
): boolean => (platform === "pe" ? /[\\/]/u.test(value) : value.includes("/"));

const unixModuleCandidates = (
  value: string,
  suffix: ".so" | ".dylib",
): readonly string[] => {
  const suffixIndex = value.indexOf(suffix);
  const containsSuffix =
    suffixIndex >= 0 &&
    (suffixIndex + suffix.length === value.length ||
      value[suffixIndex + suffix.length] === ".");
  const hasPath = value.includes("/");
  const libPrefix = (name: string): string | null =>
    hasPath ? null : `lib${name}`;
  const suffixedName = `${value}${suffix}`;
  const libSuffixedName = libPrefix(suffixedName);
  const libName = libPrefix(value);
  if (containsSuffix)
    return [
      value,
      ...(libName === null ? [] : [libName]),
      suffixedName,
      ...(libSuffixedName === null ? [] : [libSuffixedName]),
    ];
  return [
    suffixedName,
    ...(libSuffixedName === null ? [] : [libSuffixedName]),
    value,
    ...(libName === null ? [] : [libName]),
  ];
};

const moduleCandidates = (
  value: string,
  platform: ManagedNativePlatform,
): readonly string[] => {
  if (isAbsoluteModulePath(value, platform)) return [value];
  if (platform === "pe")
    return /\.(dll|exe)$/iu.test(value) || value.endsWith(".")
      ? [value]
      : [value, `${value}.dll`];
  if (platform === "elf") return unixModuleCandidates(value, ".so");
  if (platform === "mach-o") return unixModuleCandidates(value, ".dylib");
  return [value];
};

const plausiblePlatformCandidates = (value: string): readonly string[] => {
  return [
    ...new Set([
      ...moduleCandidates(value, "pe"),
      ...moduleCandidates(value, "elf"),
      ...moduleCandidates(value, "mach-o"),
    ]),
  ];
};

const moduleValueCompatibility = (
  expected: string,
  observed: string,
  platform: ManagedNativePlatform,
): ModuleCompatibility => {
  const normalizePath = (path: string) =>
    platform === "pe" ? path.replaceAll("\\", "/").toLowerCase() : path;
  if (isAbsoluteModulePath(expected, platform)) {
    if (!isAbsoluteModulePath(observed, platform)) {
      const caseSensitive = platform !== "pe";
      return moduleFilename(expected, caseSensitive, platform) ===
        moduleFilename(observed, caseSensitive, platform)
        ? "unknown"
        : "mismatch";
    }
    if (normalizePath(expected) === normalizePath(observed)) return "match";
    return platform !== "pe" &&
      platform !== "elf" &&
      expected.toLowerCase() === observed.toLowerCase()
      ? "unknown"
      : "mismatch";
  }
  const exactCandidates = moduleCandidates(expected, platform);
  if (hasModulePathSeparator(expected, platform)) {
    const isObservedAbsolute = isAbsoluteModulePath(observed, platform);
    if (!isObservedAbsolute && exactCandidates.includes(observed))
      return "match";
    if (
      !isObservedAbsolute &&
      platform === "pe" &&
      exactCandidates.some(
        (candidate) => normalizePath(candidate) === normalizePath(observed),
      )
    )
      return "match";
    if (isObservedAbsolute) {
      if (
        exactCandidates.some((candidate) =>
          normalizePath(observed).endsWith(`/${normalizePath(candidate)}`),
        )
      )
        return "match";
    }
    const sameFilename = exactCandidates.some(
      (candidate) =>
        moduleFilename(candidate, false, platform) ===
        moduleFilename(observed, false, platform),
    );
    return sameFilename ? "unknown" : "mismatch";
  }
  const observedFilename = moduleFilename(observed, true, platform);
  if (exactCandidates.includes(observedFilename)) return "match";
  const caseFoldedCandidates = exactCandidates.map((candidate) =>
    moduleFilename(candidate, false, platform),
  );
  const observedFolded = moduleFilename(observed, false, platform);
  if (!caseFoldedCandidates.includes(observedFolded)) {
    if (
      platform === null &&
      plausiblePlatformCandidates(expected)
        .map((candidate) => moduleFilename(candidate, false, platform))
        .includes(observedFolded)
    )
      return "unknown";
    return "mismatch";
  }
  if (platform === "elf") return "mismatch";
  if (platform === "pe") return "match";
  return "unknown";
};

const moduleCompatibility = (
  scope: string | null,
  symbol: NativeSymbol,
  platform: ManagedNativePlatform,
): ModuleCompatibility => {
  if (
    scope === null ||
    scope.trim().length === 0 ||
    moduleFilename(scope, false, platform).length === 0
  )
    return "unknown";
  const { module_path: path, module_name: name } = symbol;
  if (path !== null && moduleFilename(path, false, platform).length === 0)
    return "unknown";
  const observedName =
    name !== null &&
    !isAbsoluteModulePath(scope, platform) &&
    moduleFilename(name, false, platform).length > 0
      ? name
      : null;
  const values = [observedName, path].filter((value) => value !== null);
  if (values.length === 0) return "unknown";
  const results = values.map((value) =>
    moduleValueCompatibility(scope, value, platform),
  );
  if (results.includes("match")) return "match";
  if (results.includes("unknown")) return "unknown";
  return "mismatch";
};

const entryPointNames = (
  managed: Pick<PinvokeImport, "import_name" | "char_set" | "no_mangle">,
  platform: ManagedNativePlatform,
): readonly string[] => {
  if (managed.import_name.length === 0) return [];
  const names = new Set<string>([managed.import_name]);
  if (!managed.no_mangle && (platform === "pe" || platform === null)) {
    if (
      managed.char_set === "unicode" ||
      (platform === "pe" && managed.char_set === "auto")
    )
      names.add(`${managed.import_name}W`);
    if (
      managed.char_set === "ansi" ||
      (platform === "pe" && managed.char_set === "not-specified")
    )
      names.add(`${managed.import_name}A`);
  }
  return [...names];
};

const candidateNames = (
  managed: PinvokeImport,
  platform: ManagedNativePlatform,
): readonly string[] => {
  const names = entryPointNames(managed, platform);
  return names.length > 0 &&
    !managed.no_mangle &&
    (platform === "pe" || platform === null) &&
    managed.call_convention === "stdcall"
    ? [...names, `_${managed.import_name}`, `_${managed.import_name}@0`]
    : names;
};

const stdcallEntryPointNames = (managed: PinvokeImport): readonly string[] =>
  !managed.no_mangle &&
  (managed.call_convention === "stdcall" ||
    managed.call_convention === "winapi")
    ? entryPointNames(managed, "pe")
    : [];

type PinvokeNativeSymbols = Pick<
  ReturnType<typeof collectNativeSymbols>,
  | "symbols"
  | "symbolIndicesByName"
  | "stdcallIndicesByEntryPoint"
  | "accepted"
  | "modulePlatformsByEvidenceId"
>;

type PinvokeMatchField =
  | "status"
  | "basis"
  | "confidence"
  | "matched_native"
  | "candidates";
type PinvokeMatch<
  Verification extends PinvokeVerification = PinvokeVerification,
> = Verification extends PinvokeVerification
  ? Pick<Verification, PinvokeMatchField>
  : never;

const pinvokeCandidates = (
  managed: PinvokeImport,
  {
    symbols,
    symbolIndicesByName,
    stdcallIndicesByEntryPoint,
    modulePlatformsByEvidenceId,
  }: PinvokeNativeSymbols,
): readonly NativeSymbol[] => {
  const selected = new Set<number>();
  for (const platform of MANAGED_NATIVE_PLATFORMS)
    for (const name of candidateNames(managed, platform))
      for (const index of symbolIndicesByName.get(name) ?? [])
        if (
          (modulePlatformsByEvidenceId.get(symbols[index]!.evidence_id) ??
            null) === platform
        )
          selected.add(index);
  for (const name of stdcallEntryPointNames(managed))
    for (const index of stdcallIndicesByEntryPoint.get(name) ?? [])
      selected.add(index);
  // Keep repeated observations distinct and retain their original order.
  return [...selected]
    .sort((left, right) => left - right)
    .map((index) => symbols[index]!);
};

const matchPinvoke = (
  managed: PinvokeImport,
  native: PinvokeNativeSymbols,
): PinvokeMatch => {
  const allCandidates = pinvokeCandidates(managed, native);
  const [first, ...remaining] = allCandidates;
  if (first === undefined)
    return {
      status: "unresolved",
      basis:
        native.accepted > 0
          ? "no-native-candidate"
          : "unsupported-native-evidence",
      confidence: "unknown",
      matched_native: null,
      candidates: [],
    };

  const candidates: [NativeSymbol, ...NativeSymbol[]] = [first, ...remaining];
  let exact: NativeSymbol | undefined;
  let exactUnknownModule: NativeSymbol | undefined;
  let firstUnknownModule: NativeSymbol | undefined;
  let decorated: NativeSymbol | undefined;
  for (const symbol of candidates) {
    const relation = moduleCompatibility(
      managed.import_scope_name,
      symbol,
      native.modulePlatformsByEvidenceId.get(symbol.evidence_id) ?? null,
    );
    const isExactName = managed.import_name === lookupSymbolName(symbol);
    if (relation === "match") {
      if (isExactName && exact === undefined) exact = symbol;
      if (decorated === undefined) decorated = symbol;
    } else if (relation === "unknown") {
      if (isExactName && exactUnknownModule === undefined)
        exactUnknownModule = symbol;
      if (firstUnknownModule === undefined) firstUnknownModule = symbol;
    }
  }
  const unknownModule = exactUnknownModule ?? firstUnknownModule;
  const selected = exact ?? decorated ?? first;
  if (exact !== undefined)
    return {
      status: "verified",
      basis: isExportInventory(selected)
        ? "exact-export-name"
        : "exact-function-name",
      confidence: "observed",
      matched_native: selected,
      candidates,
    };
  // Preserve an exact-name candidate's uncertainty, but an unrelated unknown
  // module must not displace an observed module match for a decorated name.
  if (
    unknownModule !== undefined &&
    (exactUnknownModule !== undefined || decorated === undefined)
  )
    return {
      status: "unresolved",
      basis: "module-identity-unknown",
      confidence: "unknown",
      matched_native: unknownModule,
      candidates,
    };
  if (decorated !== undefined)
    return {
      basis: "decorated-name-candidate",
      status: "inferred",
      confidence: "inferred",
      matched_native: selected,
      candidates,
    };
  return {
    status: "contradicted",
    basis: "module-mismatch",
    confidence: "unknown",
    matched_native: selected,
    candidates,
  };
};

const hasSeveralDecoratedNames = (
  { candidates }: PinvokeMatch,
  managed: PinvokeImport,
  platforms: PinvokeNativeSymbols["modulePlatformsByEvidenceId"],
): boolean =>
  new Set(
    candidates
      .filter(
        (symbol) =>
          moduleCompatibility(
            managed.import_scope_name,
            symbol,
            platforms.get(symbol.evidence_id) ?? null,
          ) === "match",
      )
      .map(({ name }) => name),
  ).size > 1;

const pinvokeLimitations = (
  match: PinvokeMatch,
  managed: PinvokeImport,
  platforms: PinvokeNativeSymbols["modulePlatformsByEvidenceId"],
): string[] => [
  ...(managed.import_scope_name === null ||
  managed.import_scope_name.trim().length === 0
    ? ["Managed declaration does not name an import scope/module."]
    : []),
  ...(match.status === "inferred"
    ? [
        "Native symbol matched a decorated candidate rather than the exact declared import name.",
        ...(hasSeveralDecoratedNames(match, managed, platforms)
          ? [
              "Several decorated names match this import; matched_native is the first one observed, not a choice based on the declared signature.",
            ]
          : []),
      ]
    : []),
  ...(match.status === "contradicted"
    ? [
        "A symbol name candidate exists, but the supplied native Evidence module identity does not match the managed import scope.",
      ]
    : []),
  ...(match.status === "unresolved"
    ? match.basis === "module-identity-unknown"
      ? [
          "A native name candidate exists, but a required module identity is unavailable; module correspondence is unknown.",
        ]
      : [
          "No supplied native export/function Evidence matched this declared import.",
        ]
    : []),
];

interface VerifyPinvokeContext {
  readonly item: PinvokeImport;
  readonly managedEvidenceId: string;
  readonly native: PinvokeNativeSymbols;
}

type PinvokeVerificationContext = Pick<
  PinvokeVerification,
  "item_id" | "managed" | "evidence_links" | "limitations"
>;

export const verifyPinvoke = ({
  item,
  managedEvidenceId,
  native,
}: VerifyPinvokeContext): PinvokeVerification => {
  const managed = {
    token: item.token,
    member_token: item.member_token,
    member_name: item.member_name,
    import_name: item.import_name,
    import_scope_name: item.import_scope_name,
    no_mangle: item.no_mangle,
    char_set: item.char_set,
    call_convention: item.call_convention,
    declaration_verification: item.verification,
  };
  const selection = matchPinvoke(item, native);
  const limitations = pinvokeLimitations(
    selection,
    item,
    native.modulePlatformsByEvidenceId,
  );
  const context: PinvokeVerificationContext = {
    item_id: `mnv_pinvoke_${digestCanonicalValue(
      {
        managedEvidenceId,
        token: item.token,
        importName: item.import_name,
        importScope: item.import_scope_name,
        candidates: selection.candidates,
      },
      "Managed/native verification",
    )}`,
    managed,
    evidence_links: [
      managedEvidenceId,
      ...new Set(selection.candidates.map(({ evidence_id: id }) => id)),
    ],
    limitations,
  };
  return { ...context, ...selection };
};

interface VerificationResultInput {
  readonly managedEvidence: Evidence;
  readonly managed: ManagedNativeBoundaryInspection;
  readonly native: {
    readonly symbols: readonly NativeSymbol[];
    readonly accepted: number;
    readonly unsupported: number;
    readonly partialExports: boolean;
    readonly exportLimitations: readonly string[];
  };
  readonly pinvokeImports: readonly PinvokeVerification[];
  readonly nativeObservationCount: number;
  readonly nativeEvidenceIds: readonly string[];
}

export const buildVerificationResult = ({
  managedEvidence,
  managed,
  native,
  pinvokeImports,
  nativeObservationCount,
  nativeEvidenceIds,
}: VerificationResultInput): Omit<
  ManagedNativeVerificationResult,
  "verification_id"
> => {
  const counts = { verified: 0, inferred: 0, unresolved: 0, contradicted: 0 };
  pinvokeImports.forEach(({ status }) => {
    if (typeof status === "string" && Object.hasOwn(counts, status))
      counts[status] += 1;
  });
  const nativeBodyUnresolved = managed.native_implementations.filter(
    ({ boundary_kind: kind }) =>
      kind !== "pinvoke" && kind !== "runtime-provided",
  ).length;
  const status = joinCoverageStatus([
    managedInspectionCoverage(managed.coverage.state),
    ...(native.unsupported !== 0 ? ["partial" as const] : []),
    ...(native.partialExports ? ["partial" as const] : []),
  ]);
  const coverage: ManagedNativeVerificationResult["coverage"] = {
    status: status === "complete" ? "complete-within-inputs" : status,
  };
  return {
    algorithm: {
      name: "rea-managed-native-verification" as const,
      token_identity: "build-local" as const,
      token_to_address_mapping: "not-inferred" as const,
    },
    managed_boundary: {
      evidence_id: managedEvidence.evidence_id,
      artifact_sha256: managed.artifact.sha256,
      artifact_path: managed.artifact.path,
      mvid: managedModuleRow(managed)?.mvid ?? null,
      metadata_status: managed.metadata.status,
      pinvoke_imports_total: managed.pinvoke_imports.length,
      native_implementations_total: managed.native_implementations.length,
      coverage_state: managed.coverage.state,
    },
    native_observations: {
      total: nativeObservationCount,
      accepted: native.accepted,
      unsupported: native.unsupported,
      symbols: native.symbols.length,
    },
    summary: {
      ...counts,
      native_body_unresolved: nativeBodyUnresolved,
    },
    pinvoke_imports: [...pinvokeImports],
    native_implementations: {
      runtime_provided: managed.native_implementations.filter(
        ({ boundary_kind }) => boundary_kind === "runtime-provided",
      ).length,
      unresolved: nativeBodyUnresolved,
      reason:
        "Managed metadata tokens and RVAs are not translated to native provider addresses by this workflow; C++/CLI, ReadyToRun, and native-body mappings require explicit provider-supported bridge evidence.",
    },
    coverage,
    evidence_links: [managedEvidence.evidence_id, ...nativeEvidenceIds],
    limitations: [
      "P/Invoke verification checks declared import names against supplied native export or function-name Evidence only.",
      "A matching native symbol verifies that a candidate export/function was observed; it does not prove CLR binding, marshaling behavior, call reachability, or runtime loading.",
      "Missing supplied native symbols are reported as unresolved, not proof that a dependency cannot exist.",
      "Managed metadata tokens and method RVAs are not interpreted as native addresses.",
      ...(managed.coverage.state === "complete"
        ? []
        : ["Managed boundary input is partial or unavailable."]),
      ...(native.unsupported === 0
        ? []
        : [
            "Some native Evidence operations were unsupported by this workflow.",
          ]),
      ...(native.partialExports
        ? ["Some native export inventories are not exhaustive."]
        : []),
      ...native.exportLimitations,
    ],
  };
};
