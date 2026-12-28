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

export interface JavaScriptRevokedStaticProjection {
  readonly sourceIndex: number;
  readonly error: AnalysisResourceConstraintError;
}

export interface JavaScriptAnalyzedSource {
  readonly javascript: JavaScriptStaticAnalysis;
  readonly module: JavaScriptModuleSemanticIr | null;
  readonly projection: JavaScriptSemanticFileProjection | null;
  readonly applicationProjectionFailure?: AnalysisResourceConstraintError;
  readonly revokedStaticProjections?: readonly JavaScriptRevokedStaticProjection[];
}

export interface JavaScriptSourceAnalysisFailure {
  readonly error: AnalysisError;
  readonly javascript: JavaScriptStaticAnalysis | null;
  readonly module: JavaScriptModuleSemanticIr | null;
  readonly projection: JavaScriptSemanticFileProjection | null;
  readonly applicationProjectionFailure?: AnalysisResourceConstraintError;
  readonly revokedStaticProjections?: readonly JavaScriptRevokedStaticProjection[];
}

export interface JavaScriptSourceAnalysisLimits {
  readonly semanticPrecision?: JavaScriptSemanticPrecisionInput;
  readonly memberMutationAllowance?: JavaScriptMemberMutationAllowance;
  readonly heapMb: number;
  readonly heapSource?: AnalysisSettingLimit["source"];
  readonly timeoutMs: number;
  readonly timeoutSource?: AnalysisSettingLimit["source"];
}

export interface JavaScriptPreparedSourceProjection {
  readonly projection: JavaScriptSemanticFileProjection | null;
  readonly admitted: () => void;
}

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

export interface JavaScriptSourceAnalysisPort {
  analyze(
    file: JavaScriptArtifactFile,
    capacity: JavaScriptSemanticProjectionCapacity,
    signal?: AbortSignal,
    onPhase?: (phase: string) => Promise<void>,
    packageType?: JavaScriptPackageType,
    purpose?: "analysis" | "preload-discovery" | "structure-only",
    prepareProjection?: JavaScriptSourceProjectionFit,
  ): Promise<Result<JavaScriptAnalyzedSource, JavaScriptSourceAnalysisFailure>>;
  settleGraphRetention?(
    retainedProjection: JavaScriptSemanticFileProjection | null,
  ): void;
  close(): Promise<void>;
}
