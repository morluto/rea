import { Ajv2020 } from "ajv/dist/2020.js";
import { fc } from "@fast-check/vitest";
import { expect, it } from "vitest";

import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { canonicalInputSchema } from "../../fixtures/canonicalOutputSchema.js";
import { resolveReference } from "../../fixtures/mcpAdvertisedSchemaValidity.js";
import { servedToolCatalog } from "../../fixtures/servedToolCatalog.js";

// Every constrained field of a canonical input contract must be visible to an
// agent in what `tools/list` serves: the served schema rejects a value the
// canonical parser rejects, or the served description names the rule. A
// violating value is derived from each contract example one field at a time,
// and the canonical parser decides whether it really violates the contract.

type JsonRecord = Record<string, unknown>;
type PathToken = string | number;

interface Finding {
  readonly tool: string;
  /** The value path, with array positions written as []. */
  readonly path: string;
  readonly keyword: string;
}

const isRecord = (value: unknown): value is JsonRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const CONSTRAINT_KEYWORDS = [
  "pattern",
  "enum",
  "const",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
] as const;
// `generated` marks a property-generated value, whose broken rule is unknown.
type ConstraintKeyword =
  | (typeof CONSTRAINT_KEYWORDS)[number]
  | (typeof ARRAY_KEYWORDS)[number]
  | "required"
  | "generated";

// Ordered so that a length-valid candidate comes first; the first candidate
// the pattern rejects is used.
const PATTERN_CANDIDATES = [
  "relative/x",
  "x",
  "X Y",
  "0",
  "-",
  "zz:zz",
  "\u0000",
  "",
];

const numericBound = (
  schema: JsonRecord,
  keyword: ConstraintKeyword,
): number | undefined => {
  const bound = schema[keyword];
  return typeof bound === "number" &&
    (schema.type === "integer" || schema.type === "number")
    ? bound
    : undefined;
};

/** The smallest numeric step the schema's type admits. */
const step = (schema: JsonRecord): number =>
  schema.type === "integer" ? 1 : 0.5;

const patternViolation = (schema: JsonRecord): unknown => {
  if (typeof schema.pattern !== "string") return undefined;
  let pattern: RegExp;
  try {
    pattern = new RegExp(schema.pattern, "u");
  } catch {
    return undefined;
  }
  const minLength = typeof schema.minLength === "number" ? schema.minLength : 0;
  const maxLength =
    typeof schema.maxLength === "number"
      ? schema.maxLength
      : Number.POSITIVE_INFINITY;
  return PATTERN_CANDIDATES.find(
    (candidate) =>
      candidate.length >= minLength &&
      candidate.length <= maxLength &&
      !pattern.test(candidate),
  );
};

const literalViolation = (allowed: unknown): unknown => {
  if (!Array.isArray(allowed)) return undefined;
  if (allowed.every((value) => typeof value === "string"))
    return "__not_an_allowed_value__";
  if (allowed.every((value) => typeof value === "number"))
    return Math.max(...allowed) + 1;
  return undefined;
};

const multipleOfViolation = (schema: JsonRecord): unknown => {
  const bound = numericBound(schema, "multipleOf");
  if (bound === undefined) return undefined;
  const lowest =
    typeof schema.minimum === "number"
      ? schema.minimum
      : typeof schema.exclusiveMinimum === "number"
        ? schema.exclusiveMinimum + step(schema)
        : 0;
  const value =
    Math.ceil(lowest / bound) * bound +
    (schema.type === "integer" ? 1 : bound / 2);
  const highest =
    typeof schema.maximum === "number"
      ? schema.maximum
      : Number.MAX_SAFE_INTEGER;
  return value <= highest && value % bound !== 0 ? value : undefined;
};

const lengthViolation = (bound: unknown, offset: number): unknown =>
  typeof bound === "number" && bound + offset >= 0 && bound < 100_000
    ? "a".repeat(bound + offset)
    : undefined;

const offsetBound = (
  schema: JsonRecord,
  keyword: ConstraintKeyword,
  offset: number,
): unknown => {
  const bound = numericBound(schema, keyword);
  return bound === undefined || !Number.isSafeInteger(Math.ceil(bound + offset))
    ? undefined
    : bound + offset;
};

// Array rules whose violation repeats an example item.
const ARRAY_KEYWORDS = ["maxItems", "uniqueItems"] as const;

/** One array violating each array rule, built from an example array. */
const ARRAY_VIOLATIONS: Readonly<
  Record<
    (typeof ARRAY_KEYWORDS)[number],
    (schema: JsonRecord, items: readonly unknown[]) => unknown
  >
> = {
  maxItems: (schema, [first]) =>
    typeof schema.maxItems === "number" && schema.maxItems < 100_000
      ? Array.from({ length: schema.maxItems + 1 }, () => first)
      : undefined,
  uniqueItems: (schema, [first]) =>
    schema.uniqueItems === true ? [first, first] : undefined,
};

/** One value violating each keyword of a schema, or undefined. */
const VIOLATIONS: Readonly<
  Record<(typeof CONSTRAINT_KEYWORDS)[number], (schema: JsonRecord) => unknown>
> = {
  pattern: patternViolation,
  enum: (schema) => literalViolation(schema.enum),
  const: (schema) => literalViolation([schema.const]),
  minLength: (schema) =>
    schema.minLength === 0 ? undefined : lengthViolation(schema.minLength, -1),
  maxLength: (schema) => lengthViolation(schema.maxLength, 1),
  minimum: (schema) => offsetBound(schema, "minimum", -step(schema)),
  maximum: (schema) => offsetBound(schema, "maximum", step(schema)),
  exclusiveMinimum: (schema) => offsetBound(schema, "exclusiveMinimum", 0),
  exclusiveMaximum: (schema) => offsetBound(schema, "exclusiveMaximum", 0),
  multipleOf: multipleOfViolation,
  minItems: (schema) => (schema.minItems === 1 ? [] : undefined),
};

/** Tokens that a description naming this rule must contain. */
const ruleTokens = (
  schema: JsonRecord,
  keyword: ConstraintKeyword,
): readonly string[] | undefined => {
  const bound = schema[keyword];
  if (keyword === "required") return [];
  if (keyword === "enum" && Array.isArray(bound)) return bound.map(String);
  if (keyword === "const") return [String(bound)];
  if (typeof bound === "number") return [String(bound)];
  // A pattern is always expressible in the served schema; guidance alone
  // cannot name it precisely.
  return undefined;
};

interface Mutation {
  readonly path: readonly PathToken[];
  readonly keyword: ConstraintKeyword;
  readonly schema: JsonRecord;
  /** Replace the value at `path`, or delete it when `delete` is set. */
  readonly value?: unknown;
  readonly delete?: true;
}

/** Where a value sits in an example input, and whether it is present. */
interface ValueSite {
  readonly value: unknown;
  readonly present: boolean;
  readonly path: readonly PathToken[];
}

/** One mutation per constraint reachable from an example in a schema. */
class MutationCollector {
  readonly mutations: Mutation[] = [];

  constructor(private readonly root: JsonRecord) {}

  visit(
    schema: unknown,
    site: ValueSite,
    seen: ReadonlySet<string> = new Set(),
  ): void {
    if (!isRecord(schema)) return;
    const { $ref } = schema;
    if (typeof $ref === "string" && !seen.has($ref))
      this.visit(
        resolveReference(this.root, $ref),
        site,
        new Set([...seen, $ref]),
      );
    for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
      const members = schema[combinator];
      if (Array.isArray(members))
        for (const member of members) this.visit(member, site, seen);
    }
    for (const keyword of CONSTRAINT_KEYWORDS) {
      if (!Object.hasOwn(schema, keyword)) continue;
      const value = VIOLATIONS[keyword](schema);
      if (value !== undefined)
        this.mutations.push({ path: site.path, keyword, schema, value });
    }
    if (site.present && Array.isArray(site.value) && site.value.length > 0)
      for (const keyword of ARRAY_KEYWORDS) {
        if (!Object.hasOwn(schema, keyword)) continue;
        const value = ARRAY_VIOLATIONS[keyword](schema, site.value);
        if (value !== undefined)
          this.mutations.push({ path: site.path, keyword, schema, value });
      }
    if (site.present) this.visitChildren(schema, site, seen);
  }

  private visitChildren(
    schema: JsonRecord,
    { value, path }: ValueSite,
    seen: ReadonlySet<string>,
  ): void {
    if (isRecord(value) && isRecord(schema.properties)) {
      const required = Array.isArray(schema.required) ? schema.required : [];
      for (const [key, property] of Object.entries(schema.properties)) {
        const present = Object.hasOwn(value, key);
        if (present && required.includes(key))
          this.mutations.push({
            path: [...path, key],
            keyword: "required",
            schema,
            delete: true,
          });
        this.visit(
          property,
          { value: value[key], present, path: [...path, key] },
          seen,
        );
      }
    }
    if (Array.isArray(value) && value.length > 0)
      this.visit(
        schema.items,
        { value: value[0], present: true, path: [...path, 0] },
        seen,
      );
  }
}

const applyMutation = (input: unknown, mutation: Mutation): unknown => {
  const copy: unknown = structuredClone(input);
  let parent: unknown = copy;
  for (const token of mutation.path.slice(0, -1))
    parent = (parent as Record<PathToken, unknown>)[token];
  const last = mutation.path.at(-1);
  if (last === undefined) return copy;
  if (mutation.delete === true)
    delete (parent as Record<PathToken, unknown>)[last];
  else (parent as Record<PathToken, unknown>)[last] = mutation.value;
  return copy;
};

const describePath = (path: readonly PathToken[]): string =>
  path.map((token) => (typeof token === "number" ? "[]" : token)).join(".");

/** The served description names a rule when it names the field and bound. */
const guidanceNamesRule = (
  description: string,
  mutation: Mutation,
): boolean => {
  const tokens = ruleTokens(mutation.schema, mutation.keyword);
  const field = mutation.path.findLast((token) => typeof token === "string");
  if (tokens === undefined || field === undefined) return false;
  return (
    description.includes(field) &&
    tokens.every((token) => description.includes(token))
  );
};

/** One constrained field of one contract example, and its served tool. */
interface ParitySite {
  readonly tool: string;
  readonly canonical: { safeParse(input: unknown): { success: boolean } };
  readonly description: string;
  readonly validate: (input: unknown) => boolean;
  readonly example: unknown;
  readonly mutation: Mutation;
}

let cachedSites: Promise<readonly ParitySite[]> | undefined;

/** Every constrained field reachable from every contract example. */
const paritySites = (): Promise<readonly ParitySite[]> =>
  (cachedSites ??= (async () => {
    const served = new Map(
      (await servedToolCatalog()).map((tool) => [tool.name, tool]),
    );
    const ajv = new Ajv2020({
      strict: false,
      validateFormats: false,
      inlineRefs: false,
      code: { optimize: false },
    });
    const sites: ParitySite[] = [];
    for (const contract of TOOL_CONTRACTS) {
      const tool = served.get(contract.name);
      if (tool === undefined) throw new Error(`${contract.name} is not served`);
      const compiled = ajv.compile(tool.inputSchema);
      const validate = (input: unknown): boolean => compiled(input);
      const canonical = canonicalInputSchema(contract.name);
      for (const example of contract.examples) {
        const collector = new MutationCollector(canonical);
        collector.visit(canonical, {
          value: example.input,
          present: true,
          path: [],
        });
        for (const mutation of collector.mutations)
          if (mutation.path.length > 0)
            sites.push({
              tool: contract.name,
              canonical: contract.inputSchema,
              description: tool.description ?? "",
              validate,
              example: example.input,
              mutation,
            });
      }
    }
    return sites;
  })());

/**
 * Judge the site's derived violation, or a generated value at its field:
 * false when the canonical parser accepts the input, true when the served
 * schema rejects it or the description names the rule, otherwise the finding.
 * Guidance never covers a generated value, whose broken rule is unknown.
 */
const judge = (
  site: ParitySite,
  generated?: { readonly value: unknown },
): Finding | boolean => {
  const mutation: Mutation =
    generated === undefined
      ? site.mutation
      : {
          path: site.mutation.path,
          schema: site.mutation.schema,
          keyword: "generated",
          value: generated.value,
        };
  const input = applyMutation(site.example, mutation);
  if (site.canonical.safeParse(input).success) return false;
  if (!site.validate(input) || guidanceNamesRule(site.description, mutation))
    return true;
  return {
    tool: site.tool,
    path: describePath(mutation.path),
    keyword: mutation.keyword,
  };
};

/** The exhaustive deterministic sweep: one violating value per site. */
const servedParityFindings = async (): Promise<{
  readonly findings: readonly Finding[];
  readonly checked: number;
}> => {
  const findings = new Map<string, Finding>();
  let checked = 0;
  for (const site of await paritySites()) {
    const verdict = judge(site);
    if (verdict === false) continue;
    checked += 1;
    if (verdict !== true) findings.set(findingKey(verdict), verdict);
  }
  return { findings: [...findings.values()], checked };
};

const findingKey = ({ tool, path, keyword }: Finding): string =>
  `${tool} ${path} ${keyword}`;

/**
 * Served constraints known to be missing, grouped by root cause. An entry is
 * `tool path keyword` for one field, or `tool path.*` for every finding below
 * a path whose served structure is omitted. Fixing a cause removes its
 * entries; an entry that no longer matches a finding fails this test.
 */
interface KnownGap {
  readonly reason: string;
  readonly findings: readonly string[];
}

const matchesKnownGap = (entry: string, finding: Finding): boolean => {
  if (!entry.endsWith(".*")) return entry === findingKey(finding);
  const prefix = entry.slice(0, -2);
  const at = `${finding.tool} ${finding.path}`;
  return at === prefix || at.startsWith(`${prefix}.`);
};

const KNOWN_GAPS: Readonly<Record<string, KnownGap>> = {
  absolutePathPattern: {
    reason:
      "#15310: mergeAllOf keeps the NUL pattern of absoluteLocalPathStringSchema and drops the absolute-path pattern.",
    findings: [
      "analyze_javascript_application input_path pattern",
      "audit_release_exposure path pattern",
      "binary_session expected_server_path pattern",
      "capture_electron_scenario application_path pattern",
      "capture_electron_scenario application_root pattern",
      "capture_electron_scenario executable_path pattern",
      "check_build_task directory pattern",
      "close_binary snapshot_path pattern",
      "compare_bundles left_bundle_path pattern",
      "compare_bundles right_bundle_path pattern",
      "decode_signal_recording path pattern",
      "decompile_all output_directory pattern",
      "export_build_environment directory pattern",
      "export_environment_bundle output_directory pattern",
      "export_environment_bundle package_tarball pattern",
      "export_environment_bundle source.path pattern",
      "export_evidence_bundle path pattern",
      "export_web_scripts capture_path pattern",
      "export_web_scripts output_directory pattern",
      "extract_artifact output_root pattern",
      "extract_firmware output_directory pattern",
      "extract_firmware path pattern",
      "import_evidence_bundle path pattern",
      "inspect_android_class mapping_path pattern",
      "inspect_android_method mapping_path pattern",
      "inspect_api_contract operations_path pattern",
      "inspect_api_contract path pattern",
      "inspect_apk_signature path pattern",
      "inspect_apple_ips join_path pattern",
      "inspect_apple_ips path pattern",
      "inspect_artifact path pattern",
      "inspect_binary_hardening path pattern",
      "inspect_binary_layout path pattern",
      "inspect_byte_entropy path pattern",
      "inspect_deb_package path pattern",
      "inspect_desktop_application path pattern",
      "inspect_devicetree path pattern",
      "inspect_dwarf_units path pattern",
      "inspect_electron_fuses path pattern",
      "inspect_elf_debug_link candidate_path pattern",
      "inspect_elf_debug_link path pattern",
      "inspect_elf_dependencies path pattern",
      "inspect_elf_notes path pattern",
      "inspect_elf_unwind_ranges path pattern",
      "inspect_erlang_beam path pattern",
      "inspect_esp_nvs path pattern",
      "inspect_evm_interface path pattern",
      "inspect_evtx_archive path pattern",
      "inspect_firmware_regions path pattern",
      "inspect_firmware_vector_table path pattern",
      "inspect_go_binary path pattern",
      "inspect_gpu_code_objects path pattern",
      "inspect_il2cpp_metadata binary_path pattern",
      "inspect_il2cpp_metadata path pattern",
      "inspect_kernel_build_config path pattern",
      "inspect_kernel_module path pattern",
      "inspect_labview_artifact path pattern",
      "inspect_macho_function_starts path pattern",
      "inspect_managed_artifact path pattern",
      "inspect_managed_members path pattern",
      "inspect_managed_native_boundaries path pattern",
      "inspect_maven_gradle_metadata path pattern",
      "inspect_model_artifact path pattern",
      "inspect_native_exports path pattern",
      "inspect_native_initializers path pattern",
      "inspect_ntfs_journal journal_path pattern",
      "inspect_ntfs_journal mft_path pattern",
      "inspect_nuget_nupkg path pattern",
      "inspect_oci_image_layout path pattern",
      "inspect_packet_capture path pattern",
      "inspect_pcap_capture path pattern",
      "inspect_pe_certificates path pattern",
      "inspect_pe_imports path pattern",
      "inspect_pe_load_config path pattern",
      "inspect_pe_overlay path pattern",
      "inspect_pe_resources path pattern",
      "inspect_pe_unwind_ranges path pattern",
      "inspect_playwright_trace path pattern",
      "inspect_python_pyc path pattern",
      "inspect_recorded_crash path pattern",
      "inspect_rust_binary path pattern",
      "inspect_sqlite_database path pattern",
      "inspect_v8_code_cache path pattern",
      "inspect_vsix_package path pattern",
      "inspect_wasm_artifact path pattern",
      "inspect_web_network_capture capture_path pattern",
      "inspect_windows_shortcut path pattern",
      "inspect_yara_matches path pattern",
      "inspect_yara_matches rule_paths.[] pattern",
      "instrument_with_frida path pattern",
      "load_frida_script path pattern",
      "measure_build_task bundle pattern",
      "open_binary path pattern",
      "open_binary snapshot_path pattern",
      "open_bundle_resources path pattern",
      "recover_javascript_sources additional_paths.[] pattern",
      "recover_javascript_sources output_directory pattern",
      "recover_javascript_sources path pattern",
      "reset_investigation save_path pattern",
      "start_build_computer source.path pattern",
      "start_gdb_session executable pattern",
      "start_gdb_session inferior_tty pattern",
      "start_rizin_debug_session inferior_tty pattern",
      "start_rizin_debug_session path pattern",
      "trace_web_module_imports import_map.path pattern",
      "trace_web_module_imports manifest_path pattern",
      "trace_web_source_location manifest_path pattern",
      "trace_web_source_location source_map.path pattern",
    ],
  },
  allOfPattern: {
    reason:
      "#15310: mergeAllOf keeps the first of two allOf patterns and drops the second.",
    findings: [
      "demangle_swift symbols.[] pattern",
      "observe_native_calls breakpoints.[].class_name pattern",
      "observe_native_calls breakpoints.[].selector pattern",
    ],
  },
  multipleOf: {
    reason:
      "#15328: multipleOf is outside the portable dialect and no guidance states it.",
    findings: [
      "inspect_esp_nvs partition_bytes multipleOf",
      "inspect_esp_nvs partition_offset multipleOf",
      "inspect_firmware_vector_table vector_table_offset multipleOf",
    ],
  },
  dialectBound: {
    reason:
      "Length bounds of 1999 or more and exclusive bounds on non-integers leave the portable dialect without guidance.",
    findings: [
      "decode_signal_recording annotations maxLength",
      "decode_signal_recording decoders maxLength",
      "decode_signal_recording input_format maxLength",
      "inspect_dart_aot abi maxLength",
      "inspect_packet_capture display_filter maxLength",
      "inspect_packet_capture fields.[] maxLength",
      "inspect_packet_fields protocol maxLength",
      "inspect_packet_fields query maxLength",
      "inspect_signal_decoders query maxLength",
      "measure_build_task budget_usd exclusiveMinimum",
      "record_build_consent words maxLength",
      "search_guidance cursor maxLength",
      "search_guidance query maxLength",
      "start_adb_activity data_uri maxLength",
      "start_build_capture state_paths.[] maxLength",
    ],
  },
  evidenceRecordAlternative: {
    reason:
      "An Evidence field also accepts a complete record, advertised as an open object, so a malformed reference matches that alternative.",
    findings: [
      "compare_web_captures after_scenario.evidence_id pattern",
      "compare_web_captures before_scenario.evidence_id pattern",
    ],
  },
  reducedRootProperty: {
    reason:
      "#15311: a reduced schema keeps only the type of each root property (reducedPropertyTypes).",
    findings: [
      "analyze_javascript_application analysis_timeout_ms maximum",
      "analyze_javascript_application analysis_timeout_ms minimum",
      "analyze_javascript_application format enum",
      "analyze_javascript_application input_path minLength",
      "analyze_javascript_application integrity_policy enum",
      "analyze_javascript_application max_heap_mb maximum",
      "analyze_javascript_application max_heap_mb minimum",
      "analyze_javascript_application max_semantic_nodes maximum",
      "analyze_javascript_application max_semantic_nodes minimum",
      "analyze_javascript_application max_semantic_nodes_per_file maximum",
      "analyze_javascript_application max_semantic_nodes_per_file minimum",
      "analyze_javascript_application max_semantic_unknowns maximum",
      "analyze_javascript_application max_semantic_unknowns minimum",
      "analyze_javascript_application max_semantic_unknowns_per_file maximum",
      "analyze_javascript_application max_semantic_unknowns_per_file minimum",
      "analyze_javascript_application semantic_analysis enum",
      "analyze_javascript_application source_paths minItems",
      "analyze_javascript_application source_paths.[] minLength",
      "analyze_web_bundle analysis_timeout_ms maximum",
      "analyze_web_bundle analysis_timeout_ms minimum",
      "analyze_web_bundle cdp_endpoint minLength",
      "analyze_web_bundle command_timeout_ms maximum",
      "analyze_web_bundle command_timeout_ms minimum",
      "analyze_web_bundle discovery_timeout_ms maximum",
      "analyze_web_bundle discovery_timeout_ms minimum",
      "analyze_web_bundle max_heap_mb maximum",
      "analyze_web_bundle max_heap_mb minimum",
      "analyze_web_bundle observation_ms minimum",
      "analyze_web_bundle source_map_fetch_timeout_ms maximum",
      "analyze_web_bundle source_map_fetch_timeout_ms minimum",
      "analyze_web_bundle target_id minLength",
      "analyze_web_bundle total_analysis_timeout_ms maximum",
      "analyze_web_bundle total_analysis_timeout_ms minimum",
      "capture_browser_scenario command_timeout_ms maximum",
      "capture_browser_scenario command_timeout_ms minimum",
      "compare_process_captures max_capture_age_ms minimum",
      "evaluate_reconstruction_coverage boundary_id pattern",
      "export_build_environment computer_id pattern",
      "inspect_api_contract format const",
      "inspect_api_contract max_file_bytes exclusiveMinimum",
      "inspect_api_contract max_file_bytes maximum",
      "trace_application_feature direction enum",
    ],
  },
  arrayRules: {
    reason:
      "#15311: the compact presentation drops maxItems and uniqueItems, and no guidance states them.",
    findings: ["inspect_managed_members type_names uniqueItems"],
  },
  reducedInput: {
    reason:
      "#15311, #13302: a reduced schema omits everything below its root properties.",
    findings: [
      "build_reconstruction_obligation_ledger evidence_bundle.*",
      "build_reconstruction_obligation_ledger manifest.*",
      "capture_browser_scenario actions.[].*",
      "capture_browser_scenario browser.*",
      "compare_artifacts left.*",
      "compare_artifacts right.*",
      "compare_source_to_bundle reference.*",
      "evaluate_reconstruction_coverage coverage.*",
      "export_build_environment tasks.[].*",
      "inspect_analysis_view source.*",
      "inspect_analysis_view view.*",
      "inspect_api_contract view.*",
      "trace_application_feature seed.*",
      "trace_javascript_semantics query.*",
    ],
  },
  depthPruned: {
    reason:
      "#15311: depth pruning replaces nested structure with a type placeholder.",
    findings: [
      "check_build_task task.checks.[].*",
      "correlate_static_and_runtime mappings.[].static.selector.*",
      "start_build_computer source.install.*",
      "verify_reconstruction specification.claims.[].*",
    ],
  },
};

const knownGapEntries = Object.values(KNOWN_GAPS).flatMap(
  ({ findings }) => findings,
);

it("serves every canonical input constraint as a schema rule or guidance", async () => {
  const { findings, checked } = await servedParityFindings();
  // Every constrained field of every contract example was exercised.
  expect(checked).toBeGreaterThan(10_000);
  expect(
    findings
      .filter(
        (finding) =>
          !knownGapEntries.some((entry) => matchesKnownGap(entry, finding)),
      )
      .map(findingKey),
    "served schemas accept these canonical violations without guidance",
  ).toEqual([]);
  expect(
    knownGapEntries.filter(
      (entry) => !findings.some((finding) => matchesKnownGap(entry, finding)),
    ),
    "these known gaps are fixed; remove them",
  ).toEqual([]);
});

// Absolute-path fields at the root, nested in objects and inside arrays. The
// sweep must derive a violating value for each one from a contract example.
const ABSOLUTE_PATH_FIELDS = [
  "analyze_javascript_application input_path",
  "binary_session expected_server_path",
  "capture_browser_scenario browser.executable_path",
  "capture_electron_scenario application_path",
  "capture_electron_scenario application_root",
  "capture_electron_scenario executable_path",
  "close_binary snapshot_path",
  "compare_bundles left_bundle_path",
  "compare_bundles right_bundle_path",
  "decompile_all output_directory",
  "export_evidence_bundle path",
  "export_web_scripts capture_path",
  "export_web_scripts output_directory",
  "extract_artifact output_root",
  "extract_firmware output_directory",
  "extract_firmware path",
  "import_evidence_bundle path",
  "inspect_analysis_view source.path",
  "inspect_api_contract operations_path",
  "inspect_api_contract path",
  "inspect_apple_ips path",
  "inspect_byte_entropy path",
  "inspect_deb_package path",
  "inspect_devicetree path",
  "inspect_elf_debug_link candidate_path",
  "inspect_elf_debug_link path",
  "inspect_elf_notes path",
  "inspect_elf_unwind_ranges path",
  "inspect_firmware_regions path",
  "inspect_go_binary path",
  "inspect_kernel_module path",
  "inspect_macho_function_starts path",
  "inspect_managed_artifact path",
  "inspect_maven_gradle_metadata path",
  "inspect_nuget_nupkg path",
  "inspect_oci_image_layout path",
  "inspect_playwright_trace path",
  "inspect_python_pyc path",
  "inspect_v8_code_cache path",
  "inspect_vsix_package path",
  "inspect_yara_matches path",
  "inspect_yara_matches rule_paths.[]",
  "open_binary path",
  "open_binary snapshot_path",
  "recover_javascript_sources additional_paths.[]",
  "recover_javascript_sources output_directory",
  "recover_javascript_sources path",
] as const;

it("derives violations for root, nested and array path fields", async () => {
  const visited = new Set(
    (await paritySites())
      .filter(({ mutation }) => mutation.keyword === "pattern")
      .map(({ tool, mutation }) => `${tool} ${describePath(mutation.path)}`),
  );
  expect(ABSOLUTE_PATH_FIELDS.filter((field) => !visited.has(field))).toEqual(
    [],
  );
});

/**
 * Fields whose canonical rule lives in a `.refine()` or transform, so the
 * served schema has no keyword for it and no guidance names it. The generated
 * property found each; the value is one input runtime rejects and the served
 * schema accepts. Endpoint fields are #15319; the UEFI paths check
 * absoluteness in a refinement instead of the shared pattern; Frida `program`
 * and objdump fields depend on a cross-field rule.
 */
const REFINEMENT_GAPS: Readonly<Record<string, string>> = {
  "capture_web_screenshot cdp_endpoint": "a",
  "extract_uefi_firmware output_directory": "a",
  "extract_uefi_firmware path": "a",
  "guided_workflows workflow_id": "a",
  "inspect_electron_page cdp_endpoint": "a",
  "inspect_native_data_type address": "jpc^!",
  "inspect_uefi_firmware path": "a",
  "inspect_uefi_nvram path": "a",
  "inspect_web_event_listeners cdp_endpoint": "a",
  "inspect_web_page cdp_endpoint": "a",
  "inspect_with_objdump path": "a",
  "inspect_with_objdump symbol": ".",
  "instrument_with_frida program": "a",
  "list_browser_targets cdp_endpoint": "a",
  "list_electron_targets cdp_endpoint": "a",
  "list_javascript_runtime_targets inspector_endpoint": "a",
  "observe_javascript_runtime inspector_endpoint": "a",
  "observe_web_execution cdp_endpoint": "a",
  "observe_web_session cdp_endpoint": "a",
  "record_unknown domain": " ",
  "start_frida_session program": "a",
};

it("keeps the refinement gaps current", async () => {
  const sites = await paritySites();
  // A gap remains while some example still lets the value through.
  const fixed = Object.entries(REFINEMENT_GAPS).filter(
    ([field, value]) =>
      !sites.some(
        (site) =>
          `${site.tool} ${describePath(site.mutation.path)}` === field &&
          typeof judge(site, { value }) !== "boolean",
      ),
  );
  expect(fixed, "these refinement gaps are fixed; remove them").toEqual([]);
});

// Relative paths, separators, NUL, whitespace and arbitrary short text.
const stringViolation = fc.oneof(
  fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}(?:\/[a-z0-9_.-]{1,8}){0,2}$/u),
  fc.constantFrom("", ".", "..", "a", "\u0000", " ", "C:", "\\\\"),
  fc.string({ maxLength: 24 }),
);

it("serves string constraints for generated values", async () => {
  const sites = (await paritySites()).filter(
    ({ mutation }) =>
      mutation.keyword !== "required" &&
      (mutation.schema.type === "string" || mutation.keyword === "pattern"),
  );
  // The property checks the rule a generated value breaks, not the keyword
  // that selected its site, so a known gap covers the whole field.
  const known = (finding: Finding): boolean =>
    Object.hasOwn(REFINEMENT_GAPS, `${finding.tool} ${finding.path}`) ||
    knownGapEntries.some(
      (entry) =>
        matchesKnownGap(entry, finding) ||
        entry.startsWith(`${finding.tool} ${finding.path} `),
    );
  fc.assert(
    fc.property(fc.constantFrom(...sites), stringViolation, (site, value) => {
      const verdict = judge(site, { value });
      return typeof verdict === "boolean" || known(verdict);
    }),
    { seed: 15_328, numRuns: 200 },
  );
});
