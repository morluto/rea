import type { CommandRejection } from "../../domain/commandObservation.js";
import type { EvidenceProvider } from "../../domain/evidence.js";
import type { Result } from "../../domain/result.js";
import type {
  ObjdumpSelection,
  ProviderVersionProbe,
  Radare2InspectInput,
  Radare2Input,
  Rabin2Input,
  Radiff2Input,
  Rafind2Input,
  Rahash2Input,
  Rasign2Input,
  Rasm2Input,
  RizinInput,
} from "../../domain/reverseEngineering.js";

export interface ReverseEngineeringCommandRepair {
  readonly provider: string;
  readonly setting: string;
  readonly remediationAction: string;
}

export interface ReverseEngineeringCommandDependencyProbe {
  readonly command: string;
  readonly repair: ReverseEngineeringCommandRepair;
  readonly helperBannerVersion?: {
    readonly pattern: RegExp;
    readonly floor: {
      readonly major: number;
      readonly minor: number;
      readonly patch: number;
    };
  };
}

export interface ReverseEngineeringProviderCommand {
  readonly executable: string;
  readonly arguments: readonly string[];
  readonly identity: EvidenceProvider;
  readonly repair: ReverseEngineeringCommandRepair;
  readonly limitations?: readonly string[];
  readonly rejection?: (stderr: string) => CommandRejection | undefined;
  readonly environmentOverrides?: Readonly<NodeJS.ProcessEnv>;
  readonly dependencyProbe?: ReverseEngineeringCommandDependencyProbe;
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
  radare2(input: Radare2Input): ReverseEngineeringCommandSelection;
  radare2Inspect(
    input: Radare2InspectInput,
  ): ReverseEngineeringCommandSelection;
  radiff2(input: Radiff2Input): ReverseEngineeringCommandSelection;
  rabin2(input: Rabin2Input): ReverseEngineeringCommandSelection;
  rasm2(input: Rasm2Input): ReverseEngineeringCommandSelection;
  rafind2(input: Rafind2Input): ReverseEngineeringCommandSelection;
  rahash2(input: Rahash2Input): ReverseEngineeringCommandSelection;
  rasign2(input: Rasign2Input): ReverseEngineeringCommandSelection;
}
