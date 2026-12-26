import { knownCoverage, CoverageAccumulator } from "../coverageAccumulator.js";
import { appendToMapList, groupByNonNullKey } from "../appendToMapList.js";
import { ARTIFACT_INTEGRITY_CHECKS } from "../artifactOperationError.js";
import { coverageStatusSchema } from "../coverage.js";
import { excludedValues } from "../schemaConstraints.js";
import { z } from "zod";
import {
  androidJnaClasses,
  androidJnaClassOf,
  androidJnaLibraryFile,
  androidJnaUnresolvedClassUnknowns,
  type AndroidJnaClass,
} from "./androidJnaBindings.js";
import {
  androidJnaRegistrationSchema,
  androidManifestSplitsSchema,
  androidNativeDeclarationSchema,
  androidNativeDeclarationsSchema,
  type AndroidNativeDeclarations,
} from "./androidNativeDeclarations.js";
import {
  androidJniLibraryFactsSchema,
  androidJniTableEntrySchema,
} from "./androidJniLibraryFacts.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import type { JsonValue } from "../jsonValue.js";
import { err, ok, type Result } from "../result.js";
import { dexDescriptorSchema } from "./dexTypes.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

const count = z.int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const address = z.string().regex(/^0x[0-9a-f]+$/u);
const status = coverageStatusSchema;
const ABI_LAYOUTS = new Map<string, readonly [string, number]>([
  ["arm64-v8a", ["arm64", 64]],
  ["armeabi-v7a", ["arm", 32]],
  ["armeabi", ["arm", 32]],
  ["x86", ["386", 32]],
  ["x86_64", ["amd64", 64]],
]);
export const androidJniSelectionSchema = z.strictObject({
  class_name: z.string().min(1).exactOptional(),
  method_names: z.array(z.string().min(1)).exactOptional(),
  descriptors: z.array(dexDescriptorSchema).exactOptional(),
  abis: z.array(z.string().min(1)).exactOptional(),
  library_paths: z.array(z.string().min(1)).exactOptional(),
});
export type AndroidJniSelection = z.infer<typeof androidJniSelectionSchema>;
export const compileAndroidJniLibrarySelection = (
  selection: AndroidJniSelection,
): ((library: { readonly abi: string; readonly path: string }) => boolean) => {
  const abis =
    selection.abis === undefined ? undefined : new Set(selection.abis);
  const paths =
    selection.library_paths === undefined
      ? undefined
      : new Set(selection.library_paths);
  return (library) =>
    (abis === undefined || abis.has(library.abi)) &&
    (paths === undefined || paths.has(library.path));
};

export const androidJniLibraryIdentitySchema = z.strictObject({
  library_id: z.string(),
  source_index: count,
  source_key: z.string(),
  path: z.string(),
  source_path: z.string(),
  abi: z.string(),
  sha256: digest.nullable(),
  size: count.nullable(),
  declared_size: count.nullable(),
  compressed_size: count.nullable(),
});
const androidJniLibraryFailureSchema = z.union([
  z.strictObject({
    kind: z.literal("integrity"),
    message: z.string(),
    integrity_check: z.enum(ARTIFACT_INTEGRITY_CHECKS),
  }),
  z.strictObject({
    kind: excludedValues(
      z.string(),
      ["integrity"],
      "an integrity failure names its integrity_check",
    ),
    message: z.string(),
  }),
]);
export const androidJniLibrarySchema = androidJniLibraryIdentitySchema.extend({
  abi_compatibility: z.enum(["consistent", "mismatch", "unknown"]),
  byte_order: z.enum(["little", "big"]).nullable(),
  architecture: z.string().nullable(),
  bits: z.union([z.literal(32), z.literal(64)]).nullable(),
  jni_on_load: z.boolean().nullable(),
  coverage: androidJniLibraryFactsSchema.shape.coverage.nullable(),
  export_count: count,
  table_count: count,
  table_entry_count: count,
  unknowns: z.array(z.string()),
  failure: androidJniLibraryFailureSchema.nullable(),
});
export const androidJniLibraryObservationSchema =
  androidJniLibraryIdentitySchema.extend({
    facts: androidJniLibraryFactsSchema.nullable(),
    failure: androidJniLibraryFailureSchema.nullable(),
  });
export type AndroidJniLibraryObservation = z.infer<
  typeof androidJniLibraryObservationSchema
>;
export const androidJniLibraryInventorySchema = z.strictObject({
  status,
  examined_entries: count,
  selected_libraries: count,
  unknowns: z.array(z.string()),
});
export const androidJniLibraryCheckpointSchema = z.strictObject({
  scan_state: z.enum(["completed", "interrupted"]),
  libraries: z.array(androidJniLibraryObservationSchema),
  inventory: androidJniLibraryInventorySchema,
});
export type AndroidJniLibraryCheckpoint = z.infer<
  typeof androidJniLibraryCheckpointSchema
>;
export const androidJniPartialFactsSchema = z.strictObject({
  selection: androidJniSelectionSchema,
  native_inventory: androidNativeDeclarationsSchema.nullable(),
  libraries: androidJniLibraryCheckpointSchema.nullable(),
});
export const androidJniDeclarationSchema =
  androidNativeDeclarationSchema.extend({
    declaration_id: z.string(),
  });
export const androidJniCandidateSchema = z.strictObject({
  candidate_id: z.string(),
  library_id: z.string(),
  basis: z.enum(["jni-export", "static-registration-table", "jna-export"]),
  name: z.string(),
  descriptor: z.string().nullable(),
  address,
  file_offset: count.nullable(),
  declaration_ids: z.array(z.string()),
  class_attribution: z.enum([
    "export-name",
    "unique-native-pair",
    "ambiguous-native-pair",
    "unknown-native-inventory",
    "no-native-declaration",
    "jna-library-name",
    "jna-symbol-only",
  ]),
  export_source_index: count.nullable(),
  table: z
    .strictObject({
      section_index: count,
      section_name: z.string().nullable(),
      table_address: address,
      entry: androidJniTableEntrySchema,
    })
    .nullable(),
});
export const androidJniBindingSchema = z.strictObject({
  declaration_id: z.string(),
  abi: z.string(),
  status: z.enum(["matched", "unmatched", "ambiguous", "unknown"]),
  coverage: status,
  candidate_ids: z.array(z.string()),
  jna: z
    .strictObject({
      mapping: androidJnaRegistrationSchema.shape.mapping,
      library_names: z.array(z.string()),
    })
    .exactOptional(),
  unknowns: z.array(z.string()),
});
export const androidJniReportSchema = z.strictObject({
  apk: z.strictObject({ path: z.string(), sha256: digest }),
  selection: androidJniSelectionSchema,
  native_inventory: androidNativeDeclarationsSchema
    .omit({ methods: true, jna_registrations: true })
    .extend({ manifest_splits: androidManifestSplitsSchema.exactOptional() }),
  library_inventory: androidJniLibraryInventorySchema,
  jna_registrations: z.array(androidJnaRegistrationSchema).exactOptional(),
  declarations: z.array(androidJniDeclarationSchema),
  selected_declaration_ids: z.array(z.string()),
  libraries: z.array(androidJniLibrarySchema),
  candidates: z.array(androidJniCandidateSchema),
  bindings: z.array(androidJniBindingSchema),
  unknowns: z.array(z.string()),
});
export type AndroidJniReport = z.infer<typeof androidJniReportSchema>;
export const ANDROID_JNI_REPORT_BYTES = 16 * 1024 * 1024;
const id = (kind: string, parts: readonly unknown[]): string =>
  `${kind}_${sha256Hex(JSON.stringify(parts))}`;

export const expectedJniNames = (
  className: string,
  method: string,
  descriptor: string,
): Result<
  { short: string; long: string },
  { kind: "escape-failure" | "capacity" }
> => {
  const precursor = [
    className.replaceAll(".", "/"),
    method,
    descriptor.slice(1, descriptor.indexOf(")")),
  ];
  let bytes = 16;
  for (const value of precursor) {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (
        code >= 48 &&
        code <= 51 &&
        (index === 0 || value.charCodeAt(index - 1) === 47)
      )
        return err({ kind: "escape-failure" });
      bytes +=
        code === 47 ||
        (code >= 48 && code <= 57) ||
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122)
          ? 2
          : code === 95 || code === 59 || code === 91
            ? 4
            : 12;
      if (bytes > ANDROID_JNI_REPORT_BYTES) return err({ kind: "capacity" });
    }
  }
  const escape = (value: string): string => {
    let result = "";
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      result +=
        code === 47
          ? "_"
          : code === 95
            ? "_1"
            : code === 59
              ? "_2"
              : code === 91
                ? "_3"
                : (code >= 48 && code <= 57) ||
                    (code >= 65 && code <= 90) ||
                    (code >= 97 && code <= 122)
                  ? value[index]
                  : `_0${code.toString(16).padStart(4, "0")}`;
    }
    return result;
  };
  const short = `Java_${escape(precursor[0]!)}_${escape(method)}`;
  return ok({ short, long: `${short}__${escape(precursor[2]!)}` });
};

type ProjectionFailure = { readonly kind: "capacity" };
const withSplitRequirements = (
  inventory: AndroidJniReport["library_inventory"],
  splits: AndroidNativeDeclarations["manifest_splits"],
): AndroidJniReport["library_inventory"] => {
  const reason =
    splits.status === "unknown"
      ? `Split APK requirements are unknown (${splits.reason}); native libraries may be in split APKs not examined here.`
      : splits.split_required || splits.required_split_types.length > 0
        ? `The manifest requires split APKs${splits.required_split_types.length === 0 ? "" : ` (${splits.required_split_types.join(", ")})`}; native libraries in those splits are not in this APK.`
        : undefined;
  return reason === undefined
    ? inventory
    : {
        ...inventory,
        status: inventory.status === "complete" ? "partial" : inventory.status,
        unknowns: [...inventory.unknowns, reason],
      };
};

const jnaBinding = ({
  declarationId,
  abi,
  jna,
  libraries,
  inventoryStatus,
  candidates,
  unresolvedClassUnknowns,
}: {
  readonly declarationId: string;
  readonly abi: string;
  readonly jna: AndroidJnaClass;
  readonly libraries: readonly AndroidJniReport["libraries"][number][];
  readonly inventoryStatus: AndroidJniReport["library_inventory"]["status"];
  readonly candidates: readonly AndroidJniReport["candidates"][number][];
  readonly unresolvedClassUnknowns: readonly string[];
}): AndroidJniReport["bindings"][number] => {
  const files = [...new Set(jna.library_names.map(androidJnaLibraryFile))];
  const selected = libraries.filter(
    ({ path }) =>
      files.length === 0 ||
      files.includes(path.slice(path.lastIndexOf("/") + 1)),
  );
  const absent = files.filter(
    (file) => !selected.some(({ path }) => path.endsWith(`/${file}`)),
  );
  const unread = selected.filter(
    ({ abi_compatibility, coverage }) =>
      abi_compatibility !== "consistent" ||
      coverage?.exports_status !== "complete",
  );
  const unknowns = [
    ...jna.other_name_sources.map(
      (source) => `The library name can also come from: ${source}.`,
    ),
    ...unresolvedClassUnknowns,
    ...(!jna.registrationObserved && unresolvedClassUnknowns.length === 0
      ? ["No JNA load call for this interface was found."]
      : []),
    ...absent.map(
      (file) =>
        `${file} is not among the examined ${abi} libraries. It can be a system library or part of another APK.`,
    ),
    ...unread.map(
      ({ path }) => `The export list of ${path} is not completely known.`,
    ),
    ...(jna.custom_options
      ? [
          "The call passes options, which can map method names to other exports.",
        ]
      : []),
    ...(files.length === 0 && inventoryStatus !== "complete"
      ? ["Some native libraries were not examined."]
      : []),
  ];
  const physical = new Set(
    candidates.map(({ library_id, address: at }) =>
      JSON.stringify([library_id, at]),
    ),
  );
  return {
    declaration_id: declarationId,
    abi,
    status:
      physical.size > 1
        ? "ambiguous"
        : physical.size === 1 && files.length !== 0
          ? "matched"
          : physical.size === 0 && unknowns.length === 0
            ? "unmatched"
            : "unknown",
    coverage: knownCoverage(unknowns.length === 0),
    candidate_ids: candidates.map(({ candidate_id }) => candidate_id),
    jna: { mapping: jna.mapping, library_names: jna.library_names },
    unknowns,
  };
};

export const projectAndroidJniBindings = (input: {
  readonly apk: AndroidJniReport["apk"];
  readonly selection: AndroidJniSelection;
  readonly inventory: AndroidNativeDeclarations;
  readonly libraries: readonly AndroidJniLibraryObservation[];
  readonly libraryInventory: AndroidJniReport["library_inventory"];
}): Result<AndroidJniReport, ProjectionFailure> => {
  const libraryInventory = withSplitRequirements(
    input.libraryInventory,
    input.inventory.manifest_splits,
  );
  const declarations = input.inventory.methods.map((method) => ({
    ...method,
    declaration_id: id("jni_method", [
      input.apk.sha256,
      method.dex_entry_index,
      method.class_index,
      method.method_index,
      method.source_index,
    ]),
  }));
  const byPair = new Map<string, string[]>();
  const byExport = new Map<string, string[]>();
  const names = new Map<string, { short: string; long: string } | null>();
  let retained = jsonValueByteLength(
    declarations as unknown as JsonValue,
    ANDROID_JNI_REPORT_BYTES,
  );
  if (retained > ANDROID_JNI_REPORT_BYTES) return err({ kind: "capacity" });
  const charge = (value: unknown) => {
    retained += jsonValueByteLength(
      value as JsonValue,
      ANDROID_JNI_REPORT_BYTES,
    );
    return retained <= ANDROID_JNI_REPORT_BYTES;
  };
  const jnaClasses = androidJnaClasses(input.inventory.jna_registrations);
  const unresolvedDirectUnknowns = androidJnaUnresolvedClassUnknowns(
    input.inventory.jna_registrations,
    "direct",
  );
  const unresolvedInterfaceUnknowns = androidJnaUnresolvedClassUnknowns(
    input.inventory.jna_registrations,
    "interface",
  );
  const jnaMethods = new Map<string, AndroidJnaClass>();
  const jnaBySymbol = new Map<string, string[]>();
  for (const method of declarations) {
    const jna = androidJnaClassOf(method, jnaClasses);
    if (jna !== undefined) {
      jnaMethods.set(method.declaration_id, jna);
      appendToMapList(jnaBySymbol, method.method_name, method.declaration_id);
      continue;
    }
    appendToMapList(
      byPair,
      JSON.stringify([method.method_name, method.descriptor]),
      method.declaration_id,
    );
    const expected = expectedJniNames(
      method.class_name,
      method.method_name,
      method.descriptor,
    );
    if (!expected.ok && expected.error.kind === "capacity")
      return err({ kind: "capacity" });
    names.set(method.declaration_id, expected.ok ? expected.value : null);
    if (expected.ok) {
      if (!charge(expected.value)) return err({ kind: "capacity" });
      appendToMapList(byExport, expected.value.short, method.declaration_id);
      appendToMapList(byExport, expected.value.long, method.declaration_id);
    }
  }
  const libraries: AndroidJniReport["libraries"] = [];
  const selectLibrary = compileAndroidJniLibrarySelection(input.selection);
  const candidates: AndroidJniReport["candidates"] = [];
  const matches = new Map<string, AndroidJniReport["candidates"][number][]>();
  const addCandidate = (
    candidate: AndroidJniReport["candidates"][number],
  ): boolean => {
    if (!charge(candidate)) return false;
    candidates.push(candidate);
    for (const method of candidate.declaration_ids) {
      const key = JSON.stringify([method, candidate.library_id]);
      appendToMapList(matches, key, candidate);
    }
    return true;
  };
  for (const observation of input.libraries) {
    if (!selectLibrary(observation)) continue;
    const { facts, failure, ...identity } = observation;
    const expected = ABI_LAYOUTS.get(identity.abi);
    const abiCompatibility =
      facts === null || expected === undefined
        ? "unknown"
        : facts.architecture === expected[0] &&
            facts.bits === expected[1] &&
            facts.byte_order === "little"
          ? "consistent"
          : "mismatch";
    const library: AndroidJniReport["libraries"][number] = {
      ...identity,
      abi_compatibility: abiCompatibility,
      byte_order: facts?.byte_order ?? null,
      architecture: facts?.architecture ?? null,
      bits: facts?.bits ?? null,
      jni_on_load: facts?.jni_on_load ?? null,
      coverage: facts?.coverage ?? null,
      export_count: facts?.exports.length ?? 0,
      table_count: facts?.tables.length ?? 0,
      table_entry_count:
        facts?.tables.reduce((sum, table) => sum + table.entries.length, 0) ??
        0,
      unknowns: facts?.unknowns ?? [],
      failure,
    };
    if (!charge(library)) return err({ kind: "capacity" });
    libraries.push(library);
    if (facts === null) continue;
    const shortNames = new Set(facts.exports.map((symbol) => symbol.name));
    const fileName = identity.path.slice(identity.path.lastIndexOf("/") + 1);
    for (const symbol of facts.exports) {
      const named: string[] = [];
      const unnamed: string[] = [];
      for (const method of jnaBySymbol.get(symbol.name) ?? []) {
        const { library_names: names } = jnaMethods.get(method)!;
        if (names.length === 0) unnamed.push(method);
        else if (names.some((name) => androidJnaLibraryFile(name) === fileName))
          named.push(method);
      }
      for (const [attribution, methods] of [
        ["jna-library-name", named],
        ["jna-symbol-only", unnamed],
      ] as const)
        if (
          methods.length !== 0 &&
          !addCandidate({
            candidate_id: id("jni_candidate", [
              identity.library_id,
              attribution,
              symbol.source_index,
            ]),
            library_id: identity.library_id,
            basis: "jna-export",
            name: symbol.name,
            descriptor: null,
            address: symbol.address,
            file_offset: symbol.file_offset,
            declaration_ids: methods,
            class_attribution: attribution,
            export_source_index: symbol.source_index,
            table: null,
          })
        )
          return err({ kind: "capacity" });
      if (!symbol.name.startsWith("Java_")) continue;
      const methods = (byExport.get(symbol.name) ?? []).filter((method) => {
        const expected = names.get(method);
        return (
          expected != null &&
          (symbol.name === expected.short || !shortNames.has(expected.short))
        );
      });
      if (
        !addCandidate({
          candidate_id: id("jni_candidate", [
            identity.library_id,
            "export",
            symbol.source_index,
          ]),
          library_id: identity.library_id,
          basis: "jni-export",
          name: symbol.name,
          descriptor: null,
          address: symbol.address,
          file_offset: symbol.file_offset,
          declaration_ids: methods,
          class_attribution: "export-name",
          export_source_index: symbol.source_index,
          table: null,
        })
      )
        return err({ kind: "capacity" });
    }
    for (const table of facts.tables)
      for (const entry of table.entries) {
        const methods =
          byPair.get(JSON.stringify([entry.name, entry.descriptor])) ?? [];
        const attribution =
          input.inventory.coverage.status !== "complete"
            ? "unknown-native-inventory"
            : methods.length === 0
              ? "no-native-declaration"
              : methods.length === 1
                ? "unique-native-pair"
                : "ambiguous-native-pair";
        if (
          !addCandidate({
            candidate_id: id("jni_candidate", [
              identity.library_id,
              "table",
              entry.slots[0]?.address,
              entry.slots[0]?.file_offset,
            ]),
            library_id: identity.library_id,
            basis: "static-registration-table",
            name: entry.name,
            descriptor: entry.descriptor,
            address: entry.function_address,
            file_offset: entry.function_file_offset,
            declaration_ids: methods,
            class_attribution: attribution,
            export_source_index: null,
            table: {
              section_index: table.section_index,
              section_name: table.section_name,
              table_address: table.table_address,
              entry,
            },
          })
        )
          return err({ kind: "capacity" });
      }
  }
  const methodNames =
    input.selection.method_names === undefined
      ? undefined
      : new Set(input.selection.method_names);
  const descriptors =
    input.selection.descriptors === undefined
      ? undefined
      : new Set(input.selection.descriptors);
  const selectedMethods = declarations.filter(
    (method) =>
      (input.selection.class_name === undefined ||
        method.class_name === input.selection.class_name) &&
      (methodNames === undefined || methodNames.has(method.method_name)) &&
      (descriptors === undefined || descriptors.has(method.descriptor)),
  );
  const selectedDeclarationIds = selectedMethods.map(
    (method) => method.declaration_id,
  );
  if (!charge(selectedDeclarationIds)) return err({ kind: "capacity" });
  const librariesByAbi = groupByNonNullKey(libraries, ({ abi }) => abi);
  const abis = [...new Set(input.selection.abis ?? librariesByAbi.keys())];
  const abiMeta = new Map(
    abis.map((abi) => {
      const abiLibraries = librariesByAbi.get(abi) ?? [];
      const consistent: AndroidJniReport["libraries"][number][] = [];
      let incomplete = libraryInventory.status !== "complete";
      for (const library of abiLibraries) {
        if (library.abi_compatibility === "consistent")
          consistent.push(library);
        else incomplete = true;
        if (library.failure !== null || library.coverage?.status !== "complete")
          incomplete = true;
      }
      return [abi, { consistent, incomplete }] as const;
    }),
  );
  const bindings: AndroidJniReport["bindings"] = [];
  for (const method of selectedMethods)
    for (const abi of abis) {
      const { consistent, incomplete } = abiMeta.get(abi)!;
      const jna = jnaMethods.get(method.declaration_id);
      if (jna !== undefined) {
        const binding = jnaBinding({
          declarationId: method.declaration_id,
          abi,
          jna,
          libraries: librariesByAbi.get(abi) ?? [],
          inventoryStatus: libraryInventory.status,
          candidates: consistent.flatMap(
            (library) =>
              matches.get(
                JSON.stringify([method.declaration_id, library.library_id]),
              ) ?? [],
          ),
          unresolvedClassUnknowns:
            jna.mapping === "direct"
              ? unresolvedDirectUnknowns
              : unresolvedInterfaceUnknowns,
        });
        if (!charge(binding)) return err({ kind: "capacity" });
        bindings.push(binding);
        continue;
      }
      const selected = consistent.flatMap(
        (library) =>
          matches.get(
            JSON.stringify([method.declaration_id, library.library_id]),
          ) ?? [],
      );
      const physical = new Set<string>();
      let ambiguous = false;
      let unknown = false;
      for (const candidate of selected) {
        physical.add(JSON.stringify([candidate.library_id, candidate.address]));
        if (candidate.class_attribution === "ambiguous-native-pair")
          ambiguous = true;
        else if (candidate.class_attribution === "unknown-native-inventory")
          unknown = true;
      }
      const hasUnresolvedDirectJna = unresolvedDirectUnknowns.length > 0;
      const binding: AndroidJniReport["bindings"][number] = {
        declaration_id: method.declaration_id,
        abi,
        status:
          physical.size > 1 || ambiguous
            ? "ambiguous"
            : unknown
              ? "unknown"
              : physical.size === 1
                ? "matched"
                : incomplete || hasUnresolvedDirectJna
                  ? "unknown"
                  : "unmatched",
        coverage: (() => {
          const acc = new CoverageAccumulator().recordComplete();
          if (incomplete)
            acc.recordOmission("JNI binding inputs are incomplete");
          if (unknown) acc.recordOmission("JNI binding resolution is unknown");
          if (hasUnresolvedDirectJna)
            acc.recordOmission(
              "JNA direct registration class target is unresolved",
            );
          return acc.finalizeKnown();
        })(),
        candidate_ids: selected.map((candidate) => candidate.candidate_id),
        unknowns: [
          ...(incomplete
            ? [
                "Selected library coverage is incomplete; additional static candidates may exist. Matched means observed candidate presence, not complete uniqueness.",
              ]
            : []),
          ...(unknown
            ? [
                "The full native declaration inventory is incomplete; table class attribution is unknown.",
              ]
            : []),
          ...unresolvedDirectUnknowns,
          ...(names.get(method.declaration_id) === null
            ? [
                "JNI name escaping failed; no VM export lookup name is asserted. RegisterNatives candidates remain applicable.",
              ]
            : []),
        ],
      };
      if (!charge(binding)) return err({ kind: "capacity" });
      bindings.push(binding);
    }
  const native_inventory = {
    scope: input.inventory.scope,
    coverage: input.inventory.coverage,
    unknowns: input.inventory.unknowns,
    manifest_splits: input.inventory.manifest_splits,
  };
  const report: AndroidJniReport = {
    apk: input.apk,
    selection: input.selection,
    native_inventory,
    library_inventory: {
      ...libraryInventory,
      selected_libraries: libraries.length,
    },
    ...(input.inventory.jna_registrations.length === 0
      ? {}
      : { jna_registrations: input.inventory.jna_registrations }),
    declarations,
    selected_declaration_ids: selectedDeclarationIds,
    libraries,
    candidates,
    bindings,
    unknowns: [
      "Static candidates do not establish library loading, RegisterNatives execution or method invocation.",
      "Runtime-built tables, encrypted/obfuscated strings and runtime-loaded code are not recovered.",
      ...(jnaMethods.size === 0
        ? []
        : [
            "JNA candidates compare the method name with export names. Function mappers and an OPTIONS field on the class can choose other names and are not read.",
          ]),
      "Uniqueness is scoped to the complete recorded root DEX native inventory and selected library occurrences.",
    ],
  };
  return jsonValueByteLength(
    report as unknown as JsonValue,
    ANDROID_JNI_REPORT_BYTES,
  ) > ANDROID_JNI_REPORT_BYTES
    ? err({ kind: "capacity" })
    : ok(report);
};
