import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";

export type MemoryRecallMode = "strict";

export interface MemoryIngestInput {
  readonly user_id: string;
  readonly text: string;
}

export interface MemoryRecallInput {
  readonly text: string;
  readonly mode?: MemoryRecallMode;
}

export interface MemoryIngestResult {
  readonly reply: JsonValue;
}

export interface MemoryRecallResult {
  readonly reply: JsonValue;
}

export interface MemoryProvider {
  ingest(
    input: MemoryIngestInput,
  ): Promise<Result<MemoryIngestResult, AnalysisError>>;
  recall(
    input: MemoryRecallInput,
  ): Promise<Result<MemoryRecallResult, AnalysisError>>;
  close(): Promise<void>;
}
