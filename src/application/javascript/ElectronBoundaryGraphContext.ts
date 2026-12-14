import type { ApplicationNode } from "../../domain/javascript/javascriptApplicationGraphSchemas.js";
import type { JavaScriptArtifactFile } from "../../domain/javascript/javascriptArtifactFiles.js";
import {
  javascriptAnalysisCoverage,
  sourceNodeFor,
  type JavaScriptArtifactGraphContext,
  type JavaScriptArtifactGraphCoverage,
  type AstEdgeInput,
} from "./JavaScriptArtifactGraphContext.js";
import {
  astObservationEvidence,
  staticInferenceEvidence,
} from "./JavaScriptArtifactGraphEvidence.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";

/** Source context common to the Electron boundary projectors. */
export interface ElectronFindingInput<Value> {
  readonly context: JavaScriptArtifactGraphContext;
  readonly file: JavaScriptArtifactFile;
  readonly value: Value;
  readonly coverage: JavaScriptArtifactGraphCoverage;
}

/** Visit analyzed files in artifact order with their original source coverage. */
export function* electronGraphFiles(context: JavaScriptArtifactGraphContext) {
  for (const { file, javascript } of context.analysis.files) {
    if (javascript === null) continue;
    yield {
      file,
      javascript,
      coverage: javascriptAnalysisCoverage(javascript),
    };
  }
}

/** Values for one Electron syntax relationship retained in the graph. */
export interface ElectronGraphEdgeInput extends AstEdgeInput {
  readonly relation:
    | "contains"
    | "loads"
    | "imports"
    | "maps_to"
    | "exposes"
    | "sends"
    | "invokes"
    | "calls"
    | "handles";
  readonly operation: string;
  readonly confidence?: "high" | "medium" | "low";
  readonly limitations?: readonly string[];
  readonly loaderAuthority?: "candidate" | undefined;
}

/** Candidate syntax does not establish that the receiver is Electron. */
export const ELECTRON_CANDIDATE_LIMITATION =
  "The Electron module loader is unknown, so this relationship is only a candidate.";

/** Preserve syntax with uncertainty when its Electron receiver is unproven. */
export const electronFindingEvidence = (
  input: Parameters<typeof astObservationEvidence>[0],
  loaderAuthority: ElectronGraphEdgeInput["loaderAuthority"],
  kind: "observation" | "inference" = "observation",
) => {
  if (loaderAuthority === "candidate")
    return staticInferenceEvidence({
      ...input,
      confidence: "low",
      limitations: [
        ...(input.limitations ?? []),
        ELECTRON_CANDIDATE_LIMITATION,
      ],
    });
  return kind === "observation"
    ? astObservationEvidence(input)
    : staticInferenceEvidence(input);
};

/** Resolve the file or recovered bundle module that owns one finding. */
export const electronFindingSourceNode = (
  context: JavaScriptArtifactGraphContext,
  file: JavaScriptArtifactFile,
  {
    module_key: moduleKey,
    module_runtime: runtime,
  }: {
    readonly module_key: string | null;
    readonly module_runtime?: string | null | undefined;
  },
): ApplicationNode | undefined =>
  moduleKey === null
    ? (context.assetNodes.get(file.path) ?? context.fileNodes.get(file.path))
    : sourceNodeFor(context, file.path, moduleKey, runtime ?? undefined);

/** Observation-scoped identity shared safely across different artifact files. */
export const electronObservationIdentity = (
  context: JavaScriptArtifactGraphContext,
  scope: string,
  key: string,
) => ({
  strategy: "observation-fingerprint" as const,
  stability: "observation-only" as const,
  observation_sha256: sha256Hex(
    `${context.snapshot.manifest.root_sha256}\0${scope}\0${key}`,
  ),
  scope,
});

const addElectronEdge = (
  context: JavaScriptArtifactGraphContext,
  input: ElectronGraphEdgeInput,
  kind: "observation" | "inference",
): void => {
  context.accumulator.addEdge({
    source_node_id: input.source.node_id,
    target_node_id: input.target.node_id,
    relation: input.relation,
    properties: {
      ...input.properties,
      ...(input.loaderAuthority === "candidate"
        ? { loader_authority: "candidate" }
        : {}),
    },
    evidence: electronFindingEvidence(
      {
        sha256: input.file.sha256,
        path: input.file.path,
        range: input.range,
        operation: input.operation,
        coverage: input.coverage,
        ...(kind === "inference" && input.confidence !== undefined
          ? { confidence: input.confidence }
          : {}),
        ...(input.limitations === undefined
          ? {}
          : { limitations: input.limitations }),
      },
      input.loaderAuthority,
      kind,
    ),
  });
};

/** Add a direct AST syntax relationship. */
export const addElectronAstEdge = (
  context: JavaScriptArtifactGraphContext,
  input: ElectronGraphEdgeInput,
): void => addElectronEdge(context, input, "observation");

/** Add an Electron relationship that static syntax suggests but cannot prove. */
export const addElectronInferenceEdge = (
  context: JavaScriptArtifactGraphContext,
  input: ElectronGraphEdgeInput,
): void => addElectronEdge(context, input, "inference");
