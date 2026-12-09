import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  BamlDocument,
  InspectBamlInput,
} from "../../domain/managed/baml.js";
import type { Result } from "../../domain/result.js";

/** Stable read and BAML decoding, without loading WPF or the document's assemblies. */
export interface BamlPort {
  readonly identity: ProviderIdentity;
  close(): Promise<void>;
  inspect(
    input: InspectBamlInput,
    options?: ExecutionOptions,
  ): Promise<Result<BamlDocument, AnalysisError>>;
}
