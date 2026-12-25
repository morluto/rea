import type {
  JavaScriptSemanticEvidenceContext,
  JavaScriptSemanticFingerprint,
  JavaScriptSemanticGraphNode,
  JavaScriptSemanticGraphRelation,
  JavaScriptSemanticGraphUnknown,
  JavaScriptSemanticUnknownOmission,
} from "./javascriptSemanticGraphSchemas.js";

export interface JavaScriptSemanticFileProjection {
  readonly roots: readonly string[];
  readonly evidenceContexts: readonly JavaScriptSemanticEvidenceContext[];
  readonly nodes: readonly JavaScriptSemanticGraphNode[];
  readonly relations: readonly JavaScriptSemanticGraphRelation[];
  readonly unknowns: readonly JavaScriptSemanticGraphUnknown[];
  readonly unknownEmissionCounts?: Readonly<Record<string, number>>;
  readonly omittedUnknownOccurrences?: readonly JavaScriptSemanticUnknownOmission[];
  readonly fingerprints: readonly JavaScriptSemanticFingerprint[];
  readonly nodesTruncated: boolean;
}

export interface JavaScriptSemanticProjectionCapacity {
  readonly nodes: number;
  readonly unknowns: number;
}
