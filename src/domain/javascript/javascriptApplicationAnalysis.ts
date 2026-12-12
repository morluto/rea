import { z } from "zod";
import { javaScriptRouteInventorySchema } from "./javascriptRouteInventory.js";
import {
  canBorrowParsedJsonSnapshot,
  immutableJsonSnapshotMember,
  isImmutableJsonSnapshot,
} from "../immutableJson.js";

import {
  javascriptApplicationGraphSchema,
  isValidatedImmutableJavaScriptApplicationGraph,
  type JavaScriptApplicationGraph,
} from "./javascriptApplicationGraph.js";
import {
  javaScriptSemanticGraphSchema,
  isValidatedImmutableJavaScriptSemanticGraph,
  type JavaScriptSemanticGraph,
} from "./javascriptSemanticGraph.js";
import { digestSchema, prefixedDigestSchema } from "../digests.js";
import { integrityContradictionSchema } from "../artifactGraph.js";
import { artifactIntegrityPolicySchema } from "../artifactIntegrityPolicy.js";
import { localPathStringSchema } from "../localPath.js";
import { javaScriptAnalysisResourceControlsSchema } from "./javascriptAnalysisResourceControls.js";
import {
  javaScriptSourcePathsSchema,
  javaScriptSourceSelectionSchema,
} from "./javascriptSourceSelection.js";

const countSchema = z.int().min(0);

/**
 * Caller choice when a JavaScript source reaches its per-source `analysis_timeout_ms` deadline.
 *
 * `stop` interrupts the remaining sources and returns partial Evidence;
 * `record-and-continue` records the timed-out source as an explicit processing
 * gap and continues analyzing remaining sources with a fresh worker (enforcing
 * no separate whole-run deadline unless bounded via `analysis_timeout_ms`,
 * `source_paths`, or caller cancellation). Omitting this optional policy keeps
 * it out of `Evidence.parameters` while defaulting execution to `stop`.
 */
export const javaScriptTimeoutPolicySchema = z.enum([
  "stop",
  "record-and-continue",
]);

/** Parsed per-source JavaScript timeout policy. */
export type JavaScriptTimeoutPolicyName = z.infer<
  typeof javaScriptTimeoutPolicySchema
>;

/** Public target-free request for static JavaScript application analysis. */
export const analyzeJavaScriptApplicationInputSchema = z.strictObject({
  input_path: localPathStringSchema,
  format: z.enum(["auto", "asar", "directory", "file"]).default("auto"),
  integrity_policy: artifactIntegrityPolicySchema,
  timeout_policy: javaScriptTimeoutPolicySchema
    .optional()
    .describe(
      "Behavior when a JavaScript source reaches its per-source analysis_timeout_ms deadline (also used during preload discovery when module .js files are present); defaults to stop. record-and-continue records timed-out sources and continues with no separate whole-run time limit unless bounded via a smaller analysis_timeout_ms, source_paths, or caller cancellation.",
    ),
  source_paths: javaScriptSourcePathsSchema.optional(),
  ...javaScriptAnalysisResourceControlsSchema.shape,
});

/** Compact counts for the high-level Electron architecture/security surface. */
const electronBoundarySummarySchema = z.strictObject({
  browser_windows: countSchema,
  explicit_web_preferences: countSchema,
  preload_entrypoints: countSchema,
  context_bridge_apis: countSchema,
  exposed_api_members: countSchema,
  ipc: z.strictObject({
    operations: countSchema,
    literal_channels: countSchema,
    dynamic_channel_operations: countSchema,
    renderer_transmissions: countSchema,
    renderer_listeners: countSchema,
    main_handlers: countSchema,
    paired_renderer_transmissions: countSchema,
    ambiguous_renderer_transmissions: countSchema,
    unpaired_literal_renderer_transmissions: countSchema,
  }),
  sender_validation_observations: countSchema,
  utility_processes: countSchema,
  resolved_utility_entrypoints: countSchema,
  native_addon_bindings: countSchema,
  resolved_native_addon_bindings: countSchema,
  protocol_registrations: countSchema,
  /** `node:vm` compilations whose logic may live in an opaque bytecode cache. */
  v8_cached_data_compilations: countSchema.exactOptional(),
  /**
   * Whether the Electron boundary surface was actually recovered. `empty` means
   * an analyzed source names Electron but no boundary fact was recovered, so the
   * zeroes above are missing coverage and not evidence of absence. `partial`
   * means some boundary facts were recovered while other Electron-loading
   * sources were not fully examined or reported, for example after the result
   * budget ran out; counts from those sources are unknown, not zero.
   *
   * Absent when no retained fact names an Electron module. Absence is unknown
   * rather than proof that the application has no Electron surface: unread
   * sources, failed analysis, and dynamic module names can hide one.
   */
  electron_semantics: z.enum(["recovered", "partial", "empty"]).exactOptional(),
});

const reconstructionStatisticsSchema = z.strictObject({
  relevant_files: countSchema,
  nested_asar_containers: countSchema,
  text_bytes_read: countSchema,
  invalid_utf8_files: countSchema,
  parsed_javascript_files: countSchema,
  skipped_javascript_files: countSchema,
  visited_ast_nodes: countSchema,
  findings: countSchema,
  modules: countSchema,
  parse_failures: countSchema,
});

const applicationAnalysisResultShape = z.strictObject({
  input_path: z.string().min(1),
  format: z.enum(["asar", "directory", "file"]),
  root_artifact_sha256: digestSchema,
  inventory_manifest_id: prefixedDigestSchema("agm"),
  inventory_graph_sha256: digestSchema,
  integrity_contradictions: z.array(integrityContradictionSchema),
  source_selection: javaScriptSourceSelectionSchema.exactOptional(),
  graph: javascriptApplicationGraphSchema,
  summary: electronBoundarySummarySchema,
  statistics: reconstructionStatisticsSchema,
  limitations: z.array(z.string().min(1)),
  semantic_graph: javaScriptSemanticGraphSchema,
  route_inventory: javaScriptRouteInventorySchema.exactOptional(),
});

type BindingIssue = {
  readonly code: "custom";
  readonly path: PropertyKey[];
  readonly message: string;
};

function* checkApplicationBindingsSteps(
  result: z.infer<typeof applicationAnalysisResultShape>,
  context: { readonly addIssue: (issue: BindingIssue) => void },
): Generator<void> {
  if (result.semantic_graph.application_graph_id !== result.graph.graph_id)
    context.addIssue({
      code: "custom",
      path: ["semantic_graph", "application_graph_id"],
      message: "Semantic graph must commit the containing application graph",
    });
  if (
    result.semantic_graph.root_artifact_sha256 !== result.root_artifact_sha256
  )
    context.addIssue({
      code: "custom",
      path: ["semantic_graph", "root_artifact_sha256"],
      message: "Semantic graph must commit the containing root artifact",
    });
  const applicationNodeIds = new Set<string>();
  let examined = 0;
  try {
    for (const node of result.graph.nodes) {
      applicationNodeIds.add(node.node_id);
      if (
        node.kind === "artifact" &&
        (node.identity.strategy !== "content-digest" ||
          node.identity.sha256 !== result.root_artifact_sha256)
      ) {
        for (const observation of node.observations) {
          if (observation.evidence.extractor.operation === "inventory-root") {
            context.addIssue({
              code: "custom",
              path: ["root_artifact_sha256"],
              message:
                "Application artifact root must match the declared root SHA-256",
            });
            break;
          }
          if (++examined === 4096) {
            examined = 0;
            yield;
          }
        }
      }
      if (++examined === 4096) {
        examined = 0;
        yield;
      }
    }
    for (const [nodeIndex, node] of result.semantic_graph.nodes.entries()) {
      if (++examined === 4096) {
        examined = 0;
        yield;
      }
      for (const [
        identifierIndex,
        identifier,
      ] of node.application_node_ids.entries()) {
        if (!applicationNodeIds.has(identifier))
          context.addIssue({
            code: "custom",
            path: [
              "semantic_graph",
              "nodes",
              nodeIndex,
              "application_node_ids",
              identifierIndex,
            ],
            message: "Semantic node references an absent application node",
          });
        if (++examined === 4096) {
          examined = 0;
          yield;
        }
      }
    }
  } finally {
    applicationNodeIds.clear();
  }
}

/** JavaScript application analysis with an authenticated semantic companion. */
export const javascriptApplicationAnalysisResultSchema =
  applicationAnalysisResultShape.superRefine((result, context) => {
    const steps = checkApplicationBindingsSteps(result, context);
    while (!steps.next().done) {
      // Public/imported results still receive complete synchronous validation.
    }
  });

const ownedAnalysisResultShape = applicationAnalysisResultShape.extend({
  graph: z.custom<JavaScriptApplicationGraph>(
    isValidatedImmutableJavaScriptApplicationGraph,
  ),
  semantic_graph: z.custom<JavaScriptSemanticGraph>(
    isValidatedImmutableJavaScriptSemanticGraph,
  ),
});

// One successful interpretation per exact immutable source. Weak keys retain
// neither a second graph nor a source beyond its Evidence lifetime.
const validatedImmutableResults = new WeakSet<object>();
const isValidatedImmutableResult = (
  input: unknown,
): input is JavaScriptApplicationAnalysisResult =>
  typeof input === "object" &&
  input !== null &&
  validatedImmutableResults.has(input);

// Fast-path results this parser returned. Only one its owner has since sealed
// may be admitted below; a sealed copy or other sealed JSON never is.
const ownedFastPathResults = new WeakSet<object>();

/** Reuse exact owned graphs while validating metadata and cross-graph bindings. */
export function* parseOwnedJavaScriptApplicationAnalysisSteps(
  input: unknown,
): Generator<void, JavaScriptApplicationAnalysisResult> {
  if (isValidatedImmutableResult(input)) return input;
  const prepared = ownedAnalysisResultShape.safeParse(input);
  if (prepared.success) {
    const issues: BindingIssue[] = [];
    yield* checkApplicationBindingsSteps(prepared.data, {
      addIssue: (issue) => {
        issues.push(issue);
      },
    });
    if (issues.length > 0) throw new z.ZodError(issues);
    // Keep this existing fast path and its metadata normalization. Rewalking
    // already owned graphs just to borrow the wrapper would add full-graph work.
    ownedFastPathResults.add(prepared.data);
    return prepared.data;
  }
  const result = javascriptApplicationAnalysisResultSchema.parse(input);
  // Borrow only if parsing preserved the exact representation. A future schema
  // default/normalization must still return its parsed value, without caching.
  // Admission follows full validation, including completion of yielding checks.
  if (canBorrowParsedJsonSnapshot(input, result)) {
    validatedImmutableResults.add(input);
    return input;
  }
  return result;
}

const OWNED_GRAPH_FIELDS: ReadonlySet<string> = new Set([
  "graph",
  "semantic_graph",
]);

// The re-parsed wrapper must match the sealed one exactly: the owned graphs by
// identity, every other field as an exact JSON match.
const matchesSealedOwnedResult = (sealed: object, parsed: object): boolean => {
  if (Object.getPrototypeOf(sealed) !== Object.getPrototypeOf(parsed))
    return false;
  const keys = Reflect.ownKeys(sealed);
  if (keys.length !== Reflect.ownKeys(parsed).length) return false;
  for (const key of keys) {
    if (typeof key !== "string") return false;
    const a = Object.getOwnPropertyDescriptor(sealed, key);
    const b = Object.getOwnPropertyDescriptor(parsed, key);
    if (
      a === undefined ||
      b === undefined ||
      !Object.hasOwn(a, "value") ||
      !Object.hasOwn(b, "value") ||
      a.enumerable !== b.enumerable
    )
      return false;
    if (
      OWNED_GRAPH_FIELDS.has(key)
        ? a.value !== b.value
        : !canBorrowParsedJsonSnapshot(
            immutableJsonSnapshotMember(sealed, key),
            b.value,
          )
    )
      return false;
  }
  return true;
};

/**
 * Admit this parser's own fast-path result once its owner has sealed it, so a
 * later parse of that exact snapshot returns it without comparing whole graphs.
 * The sealed result passes the fast path's checks again before admission.
 */
export function* admitSealedOwnedJavaScriptApplicationResultSteps(
  result: JavaScriptApplicationAnalysisResult,
): Generator<void, boolean> {
  if (!ownedFastPathResults.has(result) || !isImmutableJsonSnapshot(result))
    return false;
  const prepared = ownedAnalysisResultShape.safeParse(result);
  if (!prepared.success || !matchesSealedOwnedResult(result, prepared.data))
    return false;
  let bound = true;
  yield* checkApplicationBindingsSteps(prepared.data, {
    addIssue: () => {
      bound = false;
    },
  });
  if (!bound) return false;
  validatedImmutableResults.add(result);
  return true;
}

/** Parsed public JavaScript application analysis request. */
export type AnalyzeJavaScriptApplicationInput = z.infer<
  typeof analyzeJavaScriptApplicationInputSchema
>;

/** Validated high-level JavaScript application analysis result. */
export type JavaScriptApplicationAnalysisResult = z.infer<
  typeof javascriptApplicationAnalysisResultSchema
>;

/** Validated high-level Electron boundary counts. */
export type ElectronBoundarySummary = z.infer<
  typeof electronBoundarySummarySchema
>;
