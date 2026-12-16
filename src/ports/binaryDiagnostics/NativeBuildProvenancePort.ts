import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  NativeBuildProvenance,
  InspectNativeBuildProvenanceInput,
} from "../../domain/native/nativeBuildProvenance.js";
import type { Result } from "../../domain/result.js";

/** Stable read and toolchain-provenance decode, independent of a disassembler session. */
export interface NativeBuildProvenancePort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectNativeBuildProvenanceInput,
    options?: ExecutionOptions,
  ): Promise<Result<NativeBuildProvenance, AnalysisError>>;
}
