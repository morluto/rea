import type { McpToolPackId } from "../contracts/mcpToolPacks.js";
import type { HostPlatform } from "../platform/HostPlatform.js";
import type { SetupNextStep } from "./SetupNextStep.js";
import type { ClientConfigurationWriteProblem } from "./ClientConfigurationPublication.js";
import type { McpToolCatalogProfile } from "../config/mcpToolCatalogProfile.js";
import type { DoctorReport, DoctorScope, runDoctor } from "./Doctor.js";
import type { LinuxDistribution } from "./LinuxHopper.js";
import type { HopperRequestFailure } from "./HopperDownload.js";
import type { HopperReleaseError } from "./HopperReleaseFeed.js";
import type {
  SkillDestination,
  SkillInstallResult,
  SetupSkillInstallError,
} from "./SetupSkill.js";
import type { Result } from "../domain/result.js";
import type {
  AnalysisCleanupObservation,
  AnalysisError,
} from "../domain/analysisErrorBase.js";
import type { SetupClient } from "./SupportedClients.js";
import type { DesktopBuildSetupHost } from "../ports/DesktopBuildHost.js";
import type {
  SetupFailureCode,
  SetupHopperInstallResult,
} from "./SetupInstallFailure.js";

export type SetupProviderEnvironment = Readonly<Record<string, string>>;

export interface SetupInitialState {
  readonly hopperPath?: string;
  readonly hopperLauncherConfigured?: boolean;
  readonly providerConfigured: boolean;
  readonly providerEnvironment: SetupProviderEnvironment;
  readonly doctor: DoctorReport;
}

export interface ClientConfigurationPartialWrite {
  readonly path: string;
  readonly backupPath?: string;
}

export type ClientConfigurationResult =
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "registration_ownership" | "invalid_configuration";
      readonly detail: string;
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "read_only_override";
      readonly detail: string;
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "conflict";
      readonly backupPath?: string;
    }
  | {
      readonly status: "unchanged" | "configured" | "skipped";
      readonly backupPath?: string;
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "path" | "target_changed" | "backup";
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "write";
      readonly failure?: ClientConfigurationWriteProblem;
      readonly backupPath?: string;
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "shadowed_member";
      readonly path: readonly string[];
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "readback";
      readonly backupPath?: string;
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "target_unavailable";
      readonly failure: {
        readonly kind: "inspect";
        readonly path: string;
        readonly detail: string;
      };
    }
  | {
      readonly status: "failed";
      readonly partialWrite?: ClientConfigurationPartialWrite;
      readonly reason: "rollback";
      readonly backupPath?: string;
      readonly failure: {
        readonly kind: "restore";
        readonly path: string;
        readonly detail: string;
      };
    };

export interface SetupActionTarget {
  readonly path: string;
  readonly operation: "create" | "update";
  readonly backupPath?: string;
}

export type ClientConfigurationInspection =
  | {
      readonly status: "already_current";
      readonly targetClient?: SetupClient;
      readonly additionalTargetPath?: string;
      readonly targets?: readonly SetupActionTarget[];
    }
  | {
      readonly status: "create" | "update";
      readonly backupPath?: string;
      readonly targetClient?: SetupClient;
      readonly additionalTargetPath?: string;
      readonly targets?: readonly SetupActionTarget[];
    }
  | {
      readonly status: "invalid";
      readonly remediation: string;
    };
export interface SetupHost extends HostPlatform {
  readonly homeDirectory: string;
  readonly linuxHopperReleaseCache?: Result<string, HopperReleaseError>;
  skillDestinations(clientIds: readonly string[]): readonly SkillDestination[];
  readonly registrationCommand: readonly string[];
  readonly registrationCommandBlocker?: string;
  readonly cliInvocation: string;
  readonly elevatedSetupNotice?: string;
  readonly nodeVersion: string;
  macosVersion(): Promise<string | undefined>;
  linuxDistribution(): Promise<LinuxDistribution | undefined>;
  initialSetupState(scope?: DoctorScope): Promise<SetupInitialState>;
  installHopper(
    replaceExisting: boolean,
    signal?: AbortSignal,
  ): Promise<SetupHopperInstallResult>;
  close?(): Promise<AnalysisError | undefined>;
  detectedClients(
    clients: readonly SetupClient[],
  ): Promise<readonly SetupClient[]>;
  supportedClients(): Promise<readonly SetupClient[]>;
  configureClient(
    client: SetupClient,
    providerEnvironment: SetupProviderEnvironment,
    command: readonly string[],
  ): Promise<ClientConfigurationResult>;
  clientNeedsConfigure(
    client: SetupClient,
    providerEnvironment: SetupProviderEnvironment,
    command: readonly string[],
  ): Promise<boolean>;
  inspectClientConfiguration(
    client: SetupClient,
    providerEnvironment: SetupProviderEnvironment,
    command: readonly string[],
  ): Promise<ClientConfigurationInspection>;
  skillNeedsInstall(clientIds: readonly string[]): Promise<boolean>;
  validateSkillDirectories(
    clientIds: readonly string[],
  ): Promise<Result<void, SetupSkillInstallError>>;
  installSkill(clientIds: readonly string[]): Promise<SkillInstallResult>;
  doctor(scope?: DoctorScope): Promise<Awaited<ReturnType<typeof runDoctor>>>;
  readonly desktopBuild?: DesktopBuildSetupHost;
}
export interface SetupResult {
  readonly status:
    | "planned"
    | "cancelled"
    | "needs_confirmation"
    | "ready"
    | "needs_human";
  readonly plannedActions: readonly SetupAction[];
  readonly appliedActions: readonly string[];
  readonly clients: Readonly<Record<string, ClientConfigurationResult>>;
  readonly doctor: SetupDoctorSummary;
  readonly clientStates: readonly SetupClientState[];
  readonly notice?: string;
  readonly remediation?: string;
  readonly nextStep?: SetupNextStep;
  readonly code?: SetupFailureCode;
  readonly download?: HopperRequestFailure;
  readonly cleanup?: AnalysisCleanupObservation | undefined;
}

export const isSetupFailure = (result: SetupResult): boolean => {
  const status = result.status;
  switch (status) {
    case "planned":
    case "cancelled":
    case "ready":
      return false;
    case "needs_confirmation":
    case "needs_human":
      return true;
    default: {
      const exhaustive: never = status;
      throw new TypeError(
        `Unhandled setup result status: ${String(exhaustive)}`,
      );
    }
  }
};

export interface SetupDoctorSummary {
  readonly healthy: boolean;
  readonly environment_healthy: boolean;
  readonly scope: DoctorReport["scope"];
  readonly hopperPath?: string;
  readonly availableProviders: readonly string[];
  readonly providerInspections?: DoctorReport["providerInspections"];
  readonly identity?: Pick<
    NonNullable<DoctorReport["identity"]>,
    "skill" | "registrations"
  >;
}

export interface SetupClientState {
  readonly client: SetupClient;
  readonly detected: boolean;
  readonly configured: boolean;
  readonly status:
    | "configured"
    | "missing"
    | "needs_configuration"
    | "foreign"
    | "invalid"
    | "unknown";
  readonly remediation?: string;
}

export const SYSTEM_PACKAGE_MANAGER_TARGET = "system package manager";

export interface SetupAction {
  readonly id: string;
  readonly kind:
    | "install_hopper"
    | "configure_client"
    | "install_skill"
    | "install_agentenv"
    | "pack_build_runtime";
  readonly label: string;
  readonly target: string;
  readonly detail: string;
  readonly external: boolean;
  readonly operation: "create" | "update" | "install";
  readonly backupPath?: string;
  readonly targets?: readonly SetupActionTarget[];
  readonly networkOrigins?: readonly string[];
  readonly commands?: readonly string[];
  readonly toolFamilies?: string;
  readonly integrity?: string;
  readonly prerequisite?: string;
}

export interface SetupOptions {
  readonly signal?: AbortSignal;
  readonly approved: boolean;
  readonly installHopper: boolean;
  readonly structured: boolean;
  readonly proposeHopper?: boolean;
  readonly clientIds?: readonly string[];
  readonly skillClientIds?: readonly string[];
  readonly installSkill?: boolean;
  readonly toolFamilies?: string;
  readonly toolPack?: McpToolPackId | "choose";
  readonly chooseToolPack?: (
    signal?: AbortSignal,
  ) => Promise<McpToolPackId | "keep" | "cancel">;
  readonly dshToolLoading?: SetupClient["dshToolLoading"];
  readonly toolCatalogProfile?: McpToolCatalogProfile;
  readonly readinessScope?: DoctorScope;
  readonly dryRun?: boolean;
  readonly allDetectedClients?: boolean;
  readonly desktopBuild?: boolean;
  readonly installAgentenv?: boolean;
  readonly onProgress?: (event: SetupProgressEvent) => void;
}

export interface SetupProgressEvent {
  readonly actionId: string;
  readonly label: string;
  readonly state: "started" | "completed" | "warning" | "failed";
  readonly detail?: string;
}

export interface SetupConfirmationDecision {
  readonly approved: boolean;
  readonly selectedActionIds: readonly string[];
  readonly cancelled?: boolean;
}

export interface SetupConfirmationContext {
  readonly stage: "select" | "confirm";
  readonly clientStates: readonly SetupClientState[];
  readonly selectedClientIds: readonly string[];
  readonly clientSelectionAllowed: boolean;
  readonly remediation?: string;
  readonly notice?: string;
}

export type SetupConfirmation = (
  actions: readonly SetupAction[],
  context?: SetupConfirmationContext,
) => Promise<boolean | SetupConfirmationDecision>;
