import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import type { Result } from "../domain/result.js";
import type {
  WebModuleFile,
  WebModuleResolutionBatch,
  WebModuleResolutionRequest,
  WebModuleTraceInput,
} from "../domain/webModuleTrace.js";
import type { SelectedWebScriptArtifacts } from "../domain/webScriptArtifacts.js";
import type { ExecutionOptions } from "./AnalysisProvider.js";

type JsonObject = Record<string, JsonValue>;

export interface WebModuleArtifacts extends SelectedWebScriptArtifacts {
  readonly importMap: {
    readonly file: WebModuleFile;
    readonly baseUrl: string;
    readonly value: JsonObject;
  } | null;
}

export interface WebModuleArtifactPort {
  close?(): Promise<void>;
  load(
    input: WebModuleTraceInput,
    options?: ExecutionOptions,
  ): Promise<Result<WebModuleArtifacts, AnalysisError>>;
}

export interface WebModuleResolutionPort {
  close?(): Promise<void>;
  resolve(
    input: WebModuleResolutionRequest,
    options?: ExecutionOptions,
  ): Promise<Result<WebModuleResolutionBatch, AnalysisError>>;
}
