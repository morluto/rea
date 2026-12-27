import type { CommandRejection } from "../../domain/commandObservation.js";
import type { EvidenceProvider } from "../../domain/evidence.js";
import type { Result } from "../../domain/result.js";
import type {
  ObjdumpSelection,
  ProviderVersionProbe,
  RizinInput,
} from "../../domain/reverseEngineering.js";
import type { RizinSuiteRequest } from "../../domain/rizin/rizinSuite.js";

export interface ReverseEngineeringCommandRepair {
  readonly provider: string;
  readonly setting: string;
  readonly remediationAction: string;
}

export interface ReverseEngineeringProviderCommand {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly identity: EvidenceProvider;
  readonly repair: ReverseEngineeringCommandRepair;
  readonly limitations?: readonly string[];
  readonly rejection?: (stderr: string) => CommandRejection | undefined;
  readonly environmentOverrides?: Readonly<NodeJS.ProcessEnv>;
  readonly versionProbe?: ProviderVersionProbe;
}

export interface ReverseEngineeringCommandUnavailable {
  readonly identity: EvidenceProvider;
  readonly repair: ReverseEngineeringCommandRepair;
  readonly command: string;
  readonly reason:
    | { readonly kind: "not_found" }
    | { readonly kind: "invalid_pathext"; readonly extension: string };
}

export type ReverseEngineeringCommandSelection = Result<
  ReverseEngineeringProviderCommand,
  ReverseEngineeringCommandUnavailable
>;

export interface ReverseEngineeringCommandPort {
  objdump(input: ObjdumpSelection): ReverseEngineeringCommandSelection;
  rizin(input: RizinInput): ReverseEngineeringCommandSelection;
  rizinSuite(input: RizinSuiteRequest): ReverseEngineeringCommandSelection;
}
