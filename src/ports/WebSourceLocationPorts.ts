import type { SourceMapLimitSelection } from "../domain/sourceMapLimits.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { Result } from "../domain/result.js";
import type {
  WebSourceLocationInput,
  WebSourceMapReport,
} from "../domain/webSourceLocation.js";
import type {
  SelectedWebScriptArtifacts,
  webArtifactFileSchema,
} from "../domain/webScriptArtifacts.js";
import type { z } from "zod";
import type { ExecutionOptions } from "./AnalysisProvider.js";

export interface WebSourceLocationArtifacts extends SelectedWebScriptArtifacts {
  readonly sourceMap: {
    readonly file: z.output<typeof webArtifactFileSchema>;
    readonly url: string;
    readonly text: string;
  };
}

export interface WebSourceLocationArtifactPort {
  close?(): Promise<void>;
  load(
    input: WebSourceLocationInput,
    options?: ExecutionOptions,
  ): Promise<Result<WebSourceLocationArtifacts, AnalysisError>>;
}

export interface WebSourceMapPort {
  close?(): Promise<void>;
  trace(
    input: {
      readonly text: string;
      readonly path: string;
      readonly url: string;
      readonly position: WebSourceLocationInput["generated_position"];
      readonly decodeTimeoutMs?: number;
      readonly limits?: SourceMapLimitSelection;
    },
    options?: ExecutionOptions,
  ): Promise<Result<WebSourceMapReport, AnalysisError>>;
}
