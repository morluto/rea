import type { Buffer } from "node:buffer";

import type {
  DesktopApplicationInventory,
  DesktopCaptureEvent,
  DesktopSession,
} from "../domain/desktop/desktopCapture.js";
import type { DesktopWalk } from "../domain/desktop/desktopStateDiff.js";
import type { DesktopLibraryPolicyInput } from "../domain/desktop/libraryPolicy.js";
import type { Result } from "../domain/result.js";
import type { X11WindowProperties } from "../domain/desktop/x11Windows.js";
import type { ProviderProcessInspectionCleanup } from "../process/ProviderProcess.js";
import type { AnalysisCleanupLease } from "../resources/index.js";
import type { DesktopCaptureStore } from "./CaptureContentStore.js";

export interface ObservedWindow extends X11WindowProperties {
  readonly id: string;
}

export type WindowSample =
  | { readonly state: "listed"; readonly windows: readonly ObservedWindow[] }
  | { readonly state: "display_unreadable" }
  | { readonly state: "no_client_list" };

export class XpropUnavailableError extends Error {
  constructor(readonly command: string) {
    super(`${command} could not be started`);
    this.name = "XpropUnavailableError";
  }
}

export interface WindowMatching {
  readonly names: ReadonlySet<string>;
  readonly byPid: boolean;
}

export interface UnresolvedCleanup {
  readonly reason: string;
  readonly leases: readonly AnalysisCleanupLease[];
  readonly inspectionCleanup?: ProviderProcessInspectionCleanup;
}

export class DesktopSessionCleanupError extends Error {
  constructor(
    readonly primary: unknown,
    readonly cleanup: UnresolvedCleanup,
  ) {
    super(`desktop session cleanup is incomplete: ${cleanup.reason}`, {
      cause: primary,
    });
    this.name = "DesktopSessionCleanupError";
  }
}

export type LinuxApplicationRefusal =
  | {
      readonly reason: "desktop_entry_not_found";
      readonly searched: readonly string[];
    }
  | {
      readonly reason: "desktop_entry_search_incomplete";
      readonly searched: readonly string[];
    }
  | { readonly reason: "desktop_entry_invalid"; readonly detail: string }
  | { readonly reason: "executable_not_found"; readonly program: string }
  | {
      readonly reason: "executable_on_relative_path";
      readonly program: string;
    };

export interface LinuxApplicationRequest {
  readonly libraryPolicy?: DesktopLibraryPolicyInput;
  readonly desktopEntry: string | undefined;
  readonly executable: string | undefined;
  readonly arguments: readonly string[];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly home: string;
  readonly callerDirectory: string;
  readonly packageFile?: string | undefined;
}

export interface LinuxApplicationFacts {
  readonly inventory: DesktopApplicationInventory;
  readonly envProgramIndex?: number;
  readonly limitations: readonly string[];
  readonly signingKeys: ReadonlyMap<string, Buffer>;
}

export interface FoundProgram {
  readonly path: string;
  readonly fromRelativeEntry: boolean;
}

export interface HomeStateWalk extends DesktopWalk {
  readonly truncated: boolean;
  readonly unreadableDirectories: number;
  readonly uncheckedPaths: number;
  readonly mountPoints: readonly string[];
}

export interface DesktopWindowObserver {
  sample(
    refresh: (window: ObservedWindow) => boolean,
    signal?: AbortSignal,
  ): Promise<WindowSample>;
}

export type SessionRequest =
  | { readonly kind: "checkpoint"; readonly name: string | undefined }
  | { readonly kind: "stop" };

export type CheckpointTrigger = "request" | "stop" | "exit";

export interface DesktopSessionPlan {
  readonly argv: readonly string[];
  readonly envProgramIndex?: number;
  readonly workingDirectory: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly windows: DesktopWindowObserver;
  readonly windowMatching: WindowMatching;
  readonly roots: readonly string[];
  readonly maxDurationMs: number;
  readonly pollIntervalMs: number;
  readonly nextRequest: () => SessionRequest | undefined;
  readonly checkpoint: (
    name: string,
    trigger: CheckpointTrigger,
    atMs: number,
    seen: {
      readonly openedFiles: ReadonlySet<string>;
      readonly titles: readonly string[];
    },
  ) => Promise<void>;
  readonly report: (
    message: string,
    event?: DesktopCaptureEvent,
  ) => Promise<void>;
  readonly signal: AbortSignal | undefined;
}

export interface DesktopSessionOutcome {
  readonly session: DesktopSession;
  readonly unreleased: UnresolvedCleanup | undefined;
  readonly unreadableWindowSamples: number;
}

export interface DesktopCaptureProvider {
  readonly resolveProgram: (
    program: string,
    environment: Readonly<Record<string, string | undefined>>,
    startedIn: string,
  ) => Promise<FoundProgram | undefined>;
  readonly inspectApplication: (
    request: LinuxApplicationRequest,
    signal?: AbortSignal,
  ) => Promise<Result<LinuxApplicationFacts, LinuxApplicationRefusal>>;
  readonly observeWindows: (
    xprop: string,
    environment: NodeJS.ProcessEnv,
  ) => DesktopWindowObserver;
  readonly runningApplicationWindows: (
    windows: DesktopWindowObserver,
    names: ReadonlySet<string>,
    signal?: AbortSignal,
  ) => Promise<WindowSample>;
  readonly runSession: (
    plan: DesktopSessionPlan,
  ) => Promise<DesktopSessionOutcome>;
  readonly walkHome: (
    roots: readonly string[],
    excluded: readonly string[],
    maxEntries: number,
    signal?: AbortSignal,
  ) => Promise<HomeStateWalk>;
  readonly openContentStore: (
    directory: string,
    maxFileBytes: number,
    maxContentBytes: number,
  ) => Promise<DesktopCaptureStore>;
}
