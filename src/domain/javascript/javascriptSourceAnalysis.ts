import type { JavaScriptMemberMutationAllowance } from "./javascriptSemanticWorkAllowance.js";
import type { JavaScriptSemanticPrecisionInput } from "./javascriptSemanticPrecision.js";
import type {
  JavaScriptSemanticProjectionCapacity,
  JavaScriptSemanticFileProjection,
} from "./javascriptSemanticFileProjection.js";
import type { AnalysisSettingLimit } from "../analysisSettings.js";
import type { AnalysisError } from "../analysisErrorBase.js";
import type { AnalysisResourceConstraintError } from "../analysisErrorCore.js";
import type { Result } from "../result.js";
import type { JavaScriptArtifactFile } from "./javascriptArtifactFiles.js";
import type { JavaScriptStaticAnalysis } from "./javascriptStaticAnalysisTypes.js";
import type { JavaScriptModuleSemanticIr } from "./javascriptModuleSemanticIr.js";
import type { JavaScriptPackageType } from "./javascriptSourceParser.js";

/** An earlier static projection displaced to retain later static observations. */
export interface JavaScriptRevokedStaticProjection {
  /** Zero-based source-analysis call index within this worker checkout. */
  readonly sourceIndex: number;
  readonly error: AnalysisResourceConstraintError;
}

/** Portable facts collected from one inert source. */
export interface JavaScriptAnalyzedSource {
  readonly javascript: JavaScriptStaticAnalysis;
  readonly module: JavaScriptModuleSemanticIr | null;
  readonly projection: JavaScriptSemanticFileProjection | null;
  readonly applicationProjectionFailure?: AnalysisResourceConstraintError;
  readonly revokedStaticProjections?: readonly JavaScriptRevokedStaticProjection[];
}

/** Execution failure alongside facts already collected by the consumer. */
export interface JavaScriptSourceAnalysisFailure {
  readonly error: AnalysisError;
  readonly javascript: JavaScriptStaticAnalysis | null;
  readonly module: JavaScriptModuleSemanticIr | null;
  readonly projection: JavaScriptSemanticFileProjection | null;
  readonly applicationProjectionFailure?: AnalysisResourceConstraintError;
  readonly revokedStaticProjections?: readonly JavaScriptRevokedStaticProjection[];
}

/** Operational choices for source analysis, independent of transport framing. */
export interface JavaScriptSourceAnalysisLimits {
  readonly semanticPrecision?: JavaScriptSemanticPrecisionInput;
  /** Accepted member-mutation work allowance; absent means the default. */
  readonly memberMutationAllowance?: JavaScriptMemberMutationAllowance;
  readonly heapMb: number;
  /** Where `heapMb` was selected. Absent when the caller did not record it. */
  readonly heapSource?: AnalysisSettingLimit["source"];
  readonly timeoutMs: number;
  /** Where `timeoutMs` was selected. Absent when the caller did not record it. */
  readonly timeoutSource?: AnalysisSettingLimit["source"];
}

/** A caller-owned fit prepared without changing the application graph. */
export interface JavaScriptPreparedSourceProjection {
  readonly projection: JavaScriptSemanticFileProjection | null;
  readonly admitted: () => void;
}

/** Distinguish the original source ceilings from a worker-side application fit. */
export interface JavaScriptSourceProjectionLimits {
  readonly nodes: boolean;
  readonly unknowns: boolean;
  readonly applicationNodes: boolean;
  readonly applicationUnknowns: boolean;
}

export interface JavaScriptSourceProjectionFit {
  readonly capacity: JavaScriptSemanticProjectionCapacity;
  readonly prepare: (
    projection: JavaScriptSemanticFileProjection,
    sourceLimits?: JavaScriptSourceProjectionLimits,
  ) => JavaScriptPreparedSourceProjection;
}

/** Sequential source-analysis authority with independently verified cleanup. */
export interface JavaScriptSourceAnalysisPort {
  analyze(
    file: JavaScriptArtifactFile,
    capacity: JavaScriptSemanticProjectionCapacity,
    signal?: AbortSignal,
    onPhase?: (phase: string) => Promise<void>,
    /** Effective package/loader context; declared .js preloads use commonjs. */
    packageType?: JavaScriptPackageType,
    /** Discover loader declarations, or return static facts without semantic analysis. */
    purpose?: "analysis" | "preload-discovery" | "structure-only",
    prepareProjection?: JavaScriptSourceProjectionFit,
  ): Promise<Result<JavaScriptAnalyzedSource, JavaScriptSourceAnalysisFailure>>;
  settleGraphRetention?(
    retainedProjection: JavaScriptSemanticFileProjection | null,
  ): void;
  close(): Promise<void>;
}
