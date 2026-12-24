import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { EvidenceProvider } from "../../domain/evidence.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import type { Result } from "../../domain/result.js";

export const FUNCTION_ANALYSIS_PROVIDER_ID = "radare2";

export interface Radare2FunctionAnalysisCommandRecord {
  readonly view: string;
  readonly command: string;
  readonly completed: boolean;
  readonly command_error: boolean;
  readonly output: string;
  readonly output_truncated: boolean;
  readonly output_invalid_utf8: boolean;
  readonly logs: ReadonlyArray<{
    readonly type: string;
    readonly origin?: string;
    readonly message: string;
  }>;
}

export interface Radare2FunctionAnalysis {
  readonly provider: EvidenceProvider;
  readonly providerId: string;
  readonly function: string;
  readonly disassembly: JsonValue;
  readonly call_graph: JsonValue;
  readonly xrefs: JsonValue;
  readonly pseudo_code: string;
  readonly command_records: readonly Radare2FunctionAnalysisCommandRecord[];
  readonly limitations: readonly string[];
}

export interface Radare2FunctionAnalysisRequest {
  readonly path: string;
  readonly function: string;
  readonly signal?: AbortSignal;
  readonly commandTimeoutMs?: number;
}

export interface Radare2FunctionAnalysisPort {
  analyze(
    request: Radare2FunctionAnalysisRequest,
  ): Promise<Result<Radare2FunctionAnalysis, AnalysisError>>;
  retryCleanup(): Promise<Result<null, AnalysisError>>;
  pendingCleanupOwners(): readonly object[];
}
