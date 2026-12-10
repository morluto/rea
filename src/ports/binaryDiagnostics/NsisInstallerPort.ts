import type {
  ExecutionOptions,
  ProviderIdentity,
} from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type {
  InspectNsisInstallerInput,
  NsisInstaller,
} from "../../domain/native/nsisInstaller.js";
import type { Result } from "../../domain/result.js";

/** Stable read and NSIS first-header decoding, independent of a disassembler session. */
export interface NsisInstallerPort {
  readonly identity: ProviderIdentity;
  close?(): Promise<void>;
  inspect(
    input: InspectNsisInstallerInput,
    options?: ExecutionOptions,
  ): Promise<Result<NsisInstaller, AnalysisError>>;
}
