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

export const analyzeJavaScriptApplicationInputSchema = z.strictObject({
  input_path: localPathStringSchema,
  format: z.enum(["auto", "asar", "directory"]).default("auto"),
  integrity_policy: artifactIntegrityPolicySchema,
  source_paths: javaScriptSourcePathsSchema.optional(),
  ...javaScriptAnalysisResourceControlsSchema.shape,
});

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
  v8_cached_data_compilations: countSchema.exactOptional(),
  electron_semantics: z.enum(["recovered", "partial", "empty"]).exactOptional(),
  native_bridge: z
    .strictObject({
      operations: countSchema,
      dynamic_operations: countSchema,
    })
    .exactOptional(),
  unproven: z
    .strictObject({
      browser_windows: countSchema,
      context_bridge_apis: countSchema,
      ipc_operations: countSchema,
      main_handlers: countSchema,
    })
    .exactOptional(),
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
  format: z.enum(["asar", "directory"]),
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

const validatedImmutableResults = new WeakSet<object>();
const isValidatedImmutableResult = (
  input: unknown,
): input is JavaScriptApplicationAnalysisResult =>
  typeof input === "object" &&
  input !== null &&
  validatedImmutableResults.has(input);

const ownedFastPathResults = new WeakSet<object>();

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
    ownedFastPathResults.add(prepared.data);
    return prepared.data;
  }
  const result = javascriptApplicationAnalysisResultSchema.parse(input);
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

export type AnalyzeJavaScriptApplicationInput = z.infer<
  typeof analyzeJavaScriptApplicationInputSchema
>;

export type JavaScriptApplicationAnalysisResult = z.infer<
  typeof javascriptApplicationAnalysisResultSchema
>;

export type ElectronBoundarySummary = z.infer<
  typeof electronBoundarySummarySchema
>;
