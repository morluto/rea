import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  IdentifyNativeToolchainInput,
  NativeToolchainReport,
} from "../../domain/native/nativeToolchain.js";
import type { Result } from "../../domain/result.js";

/** Stable read and toolchain marker search, independent of a disassembler session. */
export interface NativeToolchainPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: IdentifyNativeToolchainInput,
    options?: ExecutionOptions,
  ): Promise<Result<NativeToolchainReport, AnalysisError>>;
}
