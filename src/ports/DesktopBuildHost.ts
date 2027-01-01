import type { execFileOutput } from "../process/ExecFileOutput.js";
import type { ArtifactResourceScope } from "../resources/index.js";

export interface RecordedProviderSettings {
  readonly unrecorded: readonly string[];
  readonly differing: readonly string[];
  readonly unresolved: readonly string[];
  readonly owned?: readonly string[];
}

export type OwnedProviderSetting = (name: string, value: string) => boolean;

export interface DesktopBuildRegistration {
  readonly client: string;
  readonly command: readonly string[];
  readonly provider_settings?: RecordedProviderSettings;
}

export type DesktopBuildRegistrationReader = (
  selectedClientIds?: readonly string[],
  providerSettings?: Readonly<Record<string, string>>,
  ownedProviderSetting?: OwnedProviderSetting,
  observeProbeSetting?: (client: string, name: string, value: string) => void,
) => Promise<readonly DesktopBuildRegistration[]>;

export type DesktopBuildCommand =
  | {
      readonly status: "found";
      readonly path: string;
      readonly source: "environment" | "path";
    }
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly value: string };

export interface DesktopBuildFacts {
  readonly ps: { readonly found: boolean; readonly detail: string };
  readonly docker: DesktopBuildCommand;
  readonly daemon:
    | { readonly status: "reachable"; readonly rootDirectory: string }
    | {
        readonly status: "permission_denied" | "unreachable";
        readonly detail: string;
      }
    | { readonly status: "unchecked" };
  readonly disk:
    | { readonly path: string; readonly freeBytes: number }
    | { readonly path: string; readonly error: string };
  readonly agentEnv: DesktopBuildCommand & {
    readonly version?: string | undefined;
  };
  readonly archive: {
    readonly path: string;
    readonly source: "environment" | "cache";
    readonly status: "current" | "missing" | "stale" | "invalid" | "unknown";
    readonly detail?: string;
  };
  readonly registrations: readonly {
    readonly client: string;
    readonly registered: boolean;
    readonly unrecorded: readonly string[];
    readonly unresolved: readonly string[];
    readonly differing?: readonly string[];
    readonly unchecked?: readonly string[];
    readonly runner?: {
      readonly status: "current" | "stale" | "invalid" | "unknown";
      readonly version?: string;
    };
  }[];
  readonly environmentSettings: readonly string[];
  readonly solveEndpoint: string | null | undefined;
  readonly leftoverContainers: readonly string[] | undefined;
}

export interface DesktopBuildFactsInput {
  readonly signal: AbortSignal;
  readonly resources: ArtifactResourceScope;
  readonly environment: Readonly<NodeJS.ProcessEnv>;
  readonly platform: NodeJS.Platform;
  readonly run: typeof execFileOutput;
  readonly clientIds: readonly string[];
  readonly registrations: (
    clientIds: readonly string[] | undefined,
    settings: Readonly<Record<string, string>>,
    owned?: undefined,
    observeProbeSetting?: (client: string, name: string, value: string) => void,
  ) => Promise<readonly DesktopBuildRegistration[]>;
}

export interface DesktopBuildSetupFacts {
  readonly settings: Readonly<Record<string, string>>;
  readonly selected: readonly string[];
  readonly archive: string;
  readonly archivePacked: boolean;
  readonly packBlocker?: string;
  readonly agentEnvVersion?: string | undefined;
  readonly uv?: { readonly path: string; readonly agentEnv: string };
  readonly recorded: Readonly<Record<string, readonly string[]>>;
}

export interface DesktopBuildSetupHost {
  facts(clientIds: readonly string[]): Promise<DesktopBuildSetupFacts>;
  packRuntime(
    archive: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  installAgentenv(
    uv: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
}
