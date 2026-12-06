import { Ajv2020 } from "ajv/dist/2020.js";
import { fc } from "@fast-check/vitest";
import { expect, it } from "vitest";
import type { z } from "zod";

import { TOOL_CONTRACTS } from "../../../src/contracts/toolContracts.js";
import { windowsAbsolutePathPattern } from "../../../src/domain/localPath.js";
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
const BOUND_PHRASES: Partial<
  Record<ConstraintKeyword, (value: string) => string>
> = {
  minLength: (value) => `at least ${value} character`,
  maxLength: (value) => `at most ${value} character`,
  minItems: (value) => `at least ${value} entr`,
  maxItems: (value) => `at most ${value} entr`,
  minimum: (value) => `at least ${value}`,
  maximum: (value) => `at most ${value}`,
  exclusiveMinimum: (value) => `greater than ${value}`,
  exclusiveMaximum: (value) => `less than ${value}`,
  multipleOf: (value) => `multiple of ${value}`,
};

/** Whether the sentence states the token as a whole value, not a prefix of one. */
const statesToken = (sentence: string, token: string): boolean =>
  new RegExp(
    `${token.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![0-9.]*[0-9])`,
    "u",
  ).test(sentence);

const ruleTokens = (
  schema: JsonRecord,
  keyword: ConstraintKeyword,
): readonly string[] | undefined => {
  const bound = schema[keyword];
  if (keyword === "required") return [];
  if (keyword === "enum" && Array.isArray(bound)) return bound.map(String);
  if (keyword === "const") return [String(bound)];
  if (typeof bound === "number") {
    // The rule's direction and unit with the complete value, as dialect
    // guidance states it, so one bound never covers another.
    const phrase = BOUND_PHRASES[keyword];
    return phrase === undefined ? undefined : [phrase(String(bound))];
  }
  if (keyword === "uniqueItems" && bound === true) return ["distinct"];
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

/** A field as the served guidance labels it, such as `paths[]` or `a.b`. */
const guidanceLabel = (path: readonly PathToken[]): string =>
  path
    .map((token) => (typeof token === "number" ? "[]" : `.${token}`))
    .join("")
    .slice(1);

/**
 * The served description names a rule when one guidance sentence labels the
 * field and states the rule's bound. A field is labelled by its full path, as
 * dialect guidance writes it, or as a key of a shape the sentence states, such
 * as the retained Evidence reference. Matching within one sentence keeps
 * unrelated numbers elsewhere in the description, or a `Defaults:` value,
 * from counting as the rule. An example states no rule, so it is excluded.
 */
const guidanceNamesRule = (
  description: string,
  mutation: Mutation,
): boolean => {
  const tokens = ruleTokens(mutation.schema, mutation.keyword);
  const key = mutation.path.at(-1);
  if (tokens === undefined || key === undefined) return false;
  const field = `\`${guidanceLabel(mutation.path)}\``;
  // Property names are identifiers, so they need no regular-expression escape.
  const statesKey = (sentence: string, name: string): boolean =>
    new RegExp(`(?<![\\w"])"?${name}"?:`, "u").test(sentence);
  const labels =
    mutation.keyword === "required"
      ? // A requirement is stated about the field by its full path, or by a
        // shape that lists every required key of the field's parent, so an
        // optional-only mention or a same-named key elsewhere never counts.
        (sentence: string) =>
          (sentence.includes(field) && REQUIREMENT.test(sentence)) ||
          (Array.isArray(mutation.schema.required) &&
            mutation.schema.required.every(
              (name) => typeof name === "string" && statesKey(sentence, name),
            ))
      : (sentence: string) =>
          sentence.includes(field) ||
          (typeof key === "string" && statesKey(sentence, key));
  return (description.split("Example arguments: ")[0] ?? "")
    .split(/(?<=\.)\s+/u)
    .some(
      (sentence) =>
        labels(sentence) &&
        tokens.every((token) => statesToken(sentence, token)),
    );
};

/** Wording that makes a field mandatory rather than merely mentioning it. */
const REQUIREMENT =
  /\b(?:requires?|required|must (?:be )?(?:given|provided|supplied|include)|always (?:give|provide))\b/iu;

/** One constrained field of one contract example, and its served tool. */
interface ParitySite {
  readonly tool: string;
  readonly canonical: {
    safeParse(
      input: unknown,
    ):
      | { readonly success: true }
      | { readonly success: false; readonly error: z.ZodError };
  };
  readonly description: string;
  /** The keywords whose served rules reject the input; empty when accepted. */
  readonly validate: (input: unknown) => readonly string[];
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
      allErrors: true,
      inlineRefs: false,
      code: { optimize: false },
    });
    const sites: ParitySite[] = [];
    for (const contract of TOOL_CONTRACTS) {
      const tool = served.get(contract.name);
      if (tool === undefined) throw new Error(`${contract.name} is not served`);
      const compiled = ajv.compile(tool.inputSchema);
      const validate = (input: unknown): readonly string[] =>
        compiled(input)
          ? []
          : (compiled.errors ?? []).map(({ keyword }) => keyword);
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
 * Served keywords that state each canonical rule. A rejection covers the rule
 * only when one of them fails, so a probe that another rule happens to reject
 * (a too-long value that also breaks a pattern) cannot hide a missing rule.
 * Integer exclusive bounds are served as inclusive ones.
 */
const SERVED_KEYWORDS: Readonly<
  Partial<Record<ConstraintKeyword, readonly string[]>>
> = {
  enum: ["enum", "const"],
  const: ["enum", "const"],
  exclusiveMinimum: ["exclusiveMinimum", "minimum"],
  exclusiveMaximum: ["exclusiveMaximum", "maximum"],
};

/** Whether the served schema rejects the input by the mutated rule. */
const servedRejects = (
  failed: readonly string[],
  keyword: ConstraintKeyword,
): boolean =>
  keyword === "generated"
    ? failed.length > 0
    : failed.some((served) =>
        (SERVED_KEYWORDS[keyword] ?? [keyword]).includes(served),
      );

/**
 * A cross-field refinement's refusal is its rule. It is stated when every
 * issue is such a refusal that names the field and appears verbatim in the
 * served description, so the agent reads the rule before its first call.
 */
const descriptionStatesRefusal = (
  description: string,
  issues: readonly z.core.$ZodIssue[],
  key: PathToken | undefined,
): boolean =>
  typeof key === "string" &&
  issues.length > 0 &&
  issues.every(
    ({ code, message }) =>
      code === "custom" &&
      new RegExp(`\\b${key}\\b`, "u").test(message) &&
      description.includes(message),
  );

/**
 * A strict root group refuses a key it lacks. The input groups state that
 * rule when the groups the input's selector values open, such as
 * `operation=architectures`, all omit the refused key.
 */
const inputGroupsOmitKey = (
  description: string,
  issues: readonly z.core.$ZodIssue[],
  path: readonly PathToken[],
  input: unknown,
): boolean => {
  const [key] = path;
  const groups = /Provide a complete input group: (.*?)\.(?:\s|$)/su
    .exec(description)?.[1]
    ?.split("; ")
    .map((group) => group.split(" + "));
  if (
    path.length !== 1 ||
    typeof key !== "string" ||
    !isRecord(input) ||
    groups === undefined ||
    issues.length === 0 ||
    !issues.every(
      (issue) => issue.code === "unrecognized_keys" && issue.keys.includes(key),
    )
  )
    return false;
  const opened = groups.filter((parts) => {
    const selectors = parts.flatMap((part) => {
      const match = /^(\w+)=(.+)$/u.exec(part);
      return match === null ? [] : [match];
    });
    return (
      selectors.length > 0 &&
      selectors.every(([, name = "", values = ""]) =>
        values.split("|").includes(String(input[name])),
      )
    );
  });
  return (
    opened.length > 0 &&
    opened.every((parts) => !parts.includes(key) && !parts.includes(`[${key}]`))
  );
};

/**
 * Judge the site's derived violation, or a generated value at its field:
 * false when the canonical parser accepts the input, true when the served
 * schema rejects it or the description names the rule, otherwise the finding.
 * Guidance covers a generated value, whose broken rule is otherwise unknown,
 * only when the description states the refusal itself or input groups that
 * exclude the field.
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
  const parsed = site.canonical.safeParse(input);
  if (parsed.success) return false;
  if (
    servedRejects(site.validate(input), mutation.keyword) ||
    guidanceNamesRule(site.description, mutation) ||
    (generated !== undefined &&
      (descriptionStatesRefusal(
        site.description,
        parsed.error.issues,
        mutation.path.at(-1),
      ) ||
        inputGroupsOmitKey(
          site.description,
          parsed.error.issues,
          mutation.path,
          input,
        )))
  )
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
      "#15311: a reduced schema keeps the rules of scalar root properties, but not array rules or a literal that differs between root union branches.",
    findings: [
      "analyze_javascript_application source_paths minItems",
      "analyze_javascript_application source_paths.[] minLength",
      "capture_browser_scenario actions minItems",
      "export_build_environment tasks maxItems",
      "export_build_environment tasks minItems",
      "extract_artifact occurrence_ids minItems",
    ],
  },
  reducedInput: {
    reason:
      "#15311, #13302: a reduced schema omits everything below its root properties.",
    findings: [
      "build_reconstruction_obligation_ledger evidence_bundle.*",
      "build_reconstruction_obligation_ledger manifest.*",
      "capture_browser_scenario actions.[].*",
      "capture_browser_scenario browser.*",
      "capture_browser_scenario start_url.*",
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
  "extract_uefi_firmware output_directory",
  "extract_uefi_firmware path",
  "extract_firmware output_directory",
  "extract_firmware path",
  "import_evidence_bundle path",
  "inspect_analysis_view source.path",
  "inspect_api_contract operations_path",
  "inspect_api_contract path",
  "inspect_apple_ips path",
  "inspect_baml path",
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
  "inspect_uefi_firmware path",
  "inspect_uefi_nvram path",
  "inspect_uniffi_library path",
  "inspect_v8_code_cache path",
  "inspect_vsix_package path",
  "inspect_yara_matches path",
  "inspect_yara_matches rule_paths.[]",
  "inventory_managed_features path",
  "open_binary path",
  "open_binary snapshot_path",
  "recover_javascript_sources additional_paths.[]",
  "recover_javascript_sources output_directory",
  "recover_javascript_sources path",
  "recover_protobuf_descriptors path",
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
 * schema accepts. Endpoint fields are #15319. Text fields that must contain a
 * non-space character serve only `minLength`; portable bundle and task names,
 * build state paths and the NUL-free Rizin command check their rule in a
 * refinement.
 */
const REFINEMENT_GAPS: Readonly<Record<string, string>> = {
  "check_build_task task.prompt": " ",
  "compare_web_captures normalization.rules.[].rule_id": " ",
  "correlate_static_and_runtime mappings.[].hypothesis.statement": " ",
  "execute_rizin_command command": "\u0000",
  "export_environment_bundle name": "0",
  "measure_build_task task": "0",
  "start_build_capture state_paths.[]": "~5 ",
  "verify_reconstruction specification.name": " ",
  // Windows accepts this rooted path. Only POSIX hosts expose the gap
  // between the portable served schema and the host's absolute-path check.
  ...(process.platform === "win32" ? {} : { "inspect_apple_ips path": "\\\\" }),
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

// Cross-field rules the served description states, as the refusal itself or
// as the input groups a selector value opens. `unstate` removes that
// statement for the control.
const STATED_RULES: readonly {
  readonly field: string;
  readonly value: string;
  readonly unstate: (description: string) => string;
}[] = [
  ["inspect_native_data_type address", "jpc^!", "Supply exactly one"],
  ["instrument_with_frida program", "a", "mode attach requires"],
  ["start_frida_session program", "a", "mode attach requires"],
].map(([field = "", value = "", rule = ""]) => ({
  field,
  value,
  unstate: (description) => description.replaceAll(rule, ""),
}));
const STATED_INPUT_GROUPS = [
  ["inspect_with_objdump path", "a"],
  ["inspect_with_objdump symbol", "."],
].map(([field = "", value = ""]) => ({
  field,
  value,
  // Groups that list their fields without the selector values.
  unstate: (description: string) => description.replaceAll(/=[\w|]+/gu, ""),
}));

it("credits a cross-field rule only while the description states it", async () => {
  const sites = await paritySites();
  for (const { field, value, unstate } of [
    ...STATED_RULES,
    ...STATED_INPUT_GROUPS,
  ]) {
    const at = sites.filter(
      (site) => `${site.tool} ${describePath(site.mutation.path)}` === field,
    );
    expect(
      at.filter((site) => typeof judge(site, { value }) !== "boolean"),
      field,
    ).toEqual([]);
    // Control: without the statement, the same value is a finding.
    expect(
      at.filter(
        (site) =>
          typeof judge(
            { ...site, description: unstate(site.description) },
            { value },
          ) !== "boolean",
      ).length,
      field,
    ).toBeGreaterThan(0);
  }
});

// Relative paths, separators, NUL, whitespace and arbitrary short text. The
// generated values are drawn once from a fixed seed and every value is judged
// at every site: sampling (site, value) pairs from the site list let any
// contract change reshuffle which fields were checked, so an old gap failed
// whichever unrelated pull request happened to draw it.
const STRING_VIOLATIONS: readonly string[] = [
  "",
  ".",
  "..",
  "a",
  "\u0000",
  " ",
  "C:",
  "\\\\",
  ...fc.sample(
    fc.oneof(
      fc.stringMatching(/^[a-z][a-z0-9_-]{0,12}(?:\/[a-z0-9_.-]{1,8}){0,2}$/u),
      fc.string({ maxLength: 24 }),
    ),
    { seed: 15_328, numRuns: 48 },
  ),
];

it("serves string constraints for generated values", async () => {
  // A single-value enum or const breaks the same rule for every wrong value,
  // so the derived sweep above already covers those fields completely.
  const sites = (await paritySites()).filter(
    ({ mutation }) =>
      mutation.keyword !== "required" &&
      mutation.keyword !== "enum" &&
      mutation.keyword !== "const" &&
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
  // An absolute path is served as the host-independent envelope, so a
  // Windows-rooted value such as `\\` is accepted wherever REA runs and the
  // executing host decides.
  // The field's pattern decides this, whichever of its keywords chose the site.
  const hostAbsolute = (site: ParitySite, value: string): boolean =>
    typeof site.mutation.schema.pattern === "string" &&
    site.mutation.schema.pattern.startsWith(
      windowsAbsolutePathPattern.source,
    ) &&
    windowsAbsolutePathPattern.test(value);
  const findings = new Map<string, string>();
  for (const site of sites)
    for (const value of STRING_VIOLATIONS) {
      if (hostAbsolute(site, value)) continue;
      const verdict = judge(site, { value });
      if (typeof verdict !== "boolean" && !known(verdict))
        findings.set(`${verdict.tool} ${verdict.path}`, value);
    }
  expect(
    Object.fromEntries([...findings].sort()),
    "served schemas accept these canonical string violations",
  ).toEqual({});
});

// The portable pattern grammar is ASCII, so `\S` is served as a class that
// admits non-ASCII whitespace; the description states the exact pattern.
it("states a pattern whose served form is wider than the canonical rule", async () => {
  const tool = (await servedToolCatalog()).find(
    ({ name }) => name === "search_guidance",
  );
  const input = { query: "\u00a0" };
  expect(
    new Ajv2020({ strict: false }).compile(tool?.inputSchema ?? {})(input),
  ).toBe(true);
  expect(
    TOOL_CONTRACTS.find(
      ({ name }) => name === "search_guidance",
    )?.inputSchema.safeParse(input).success,
  ).toBe(false);
  expect(tool?.description).toContain("`query` must match the pattern \\S.");
});

it("counts guidance only when one sentence labels the field and its rule", () => {
  const entries: Mutation = {
    path: ["filesystem_observation_paths", 0],
    keyword: "minLength",
    schema: { type: "string", minLength: 1 },
    value: "",
  };
  const distinct: Mutation = {
    path: ["type_names"],
    keyword: "uniqueItems",
    schema: { type: "array", uniqueItems: true },
    value: ["a", "a"],
  };
  // Controls: the field and an unrelated bound in separate sentences, the
  // parent field's own bound, a default and an example name no entry rule.
  for (const description of [
    "Lists filesystem_observation_paths. Stops after 1 terminal event.",
    "`filesystem_observation_paths` must contain at least 1 item.",
    'Defaults: filesystem_observation_paths=["1"].',
    'Example arguments: {"filesystem_observation_paths":["1"]}',
  ])
    expect(guidanceNamesRule(description, entries), description).toBe(false);
  expect(
    guidanceNamesRule(
      "Observes files. `filesystem_observation_paths[]` must be at least 1 character.",
      entries,
    ),
  ).toBe(true);
  // Another bound on the same field, or a longer value, is not this rule.
  const minimumLength: Mutation = {
    path: ["decoders"],
    keyword: "minLength",
    schema: { type: "string", minLength: 1, maxLength: 8192 },
    value: "",
  };
  for (const description of [
    "`decoders` must have at most 8192 characters.",
    "`decoders` must have at least 10 characters.",
  ])
    expect(guidanceNamesRule(description, minimumLength), description).toBe(
      false,
    );
  expect(
    guidanceNamesRule(
      "`decoders` must have at least 1 characters.",
      minimumLength,
    ),
  ).toBe(true);
  // A too-long locale that also breaks the pattern is covered only while the
  // served maximum itself rejects it.
  expect(servedRejects(["pattern"], "maxLength")).toBe(false);
  expect(servedRejects(["maxLength", "pattern"], "maxLength")).toBe(true);
  expect(servedRejects(["minimum"], "exclusiveMinimum")).toBe(true);
  // A requirement must be stated, not only mentioned, and a shape covers it
  // only when it lists every required key of the field's parent.
  const pid: Mutation = {
    path: ["pid"],
    keyword: "required",
    schema: { type: "object", required: ["mode", "pid"] },
    delete: true,
  };
  for (const description of [
    "`pid` is optional.",
    'Pass {"target":{"pid":1}} to select a child.',
  ])
    expect(guidanceNamesRule(description, pid), description).toBe(false);
  for (const description of [
    "`pid` is required when attaching.",
    'Give {"mode":"attach","pid":1}.',
  ])
    expect(guidanceNamesRule(description, pid), description).toBe(true);
  expect(
    guidanceNamesRule("`type_names` entries must be distinct.", distinct),
  ).toBe(true);
  expect(guidanceNamesRule("`type_names` lists names.", distinct)).toBe(false);
});
