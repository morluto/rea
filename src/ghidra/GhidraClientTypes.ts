import type { Logger } from "pino";
import type { GhidraCheckpointSelection } from "./GhidraCheckpoint.js";
import type { BridgeMaxRequestBytes } from "../config/bridgeMaxRequestBytes.js";
import type { GhidraCancelGrace } from "../config/ghidraCancelGrace.js";
import type { GhidraCheckpointSaveWait } from "../config/ghidraCheckpointSaveWait.js";
import type { BridgeMaxReplyBytes } from "../config/bridgeMaxReplyBytes.js";
import type {
  UniversalMachOSlice,
  BinaryTarget,
  MachODebugCompanion,
} from "../domain/binaryTargetTypes.js";
import type { Result } from "../domain/result.js";
import type { LinuxCgroupMemoryState } from "../process/LinuxCgroupMemory.js";
import type { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import type { GhidraLauncher } from "./GhidraLauncher.js";
import type { GhidraSessionError } from "./GhidraSessionError.js";
import type { GhidraSessionInfo } from "./GhidraSessionValues.js";
import type { GhidraTransportKind } from "./GhidraTransport.js";
import type { NativeValueFlowLimits } from "../domain/native/nativeValueFlow.js";

export type GhidraStartResult = Result<GhidraSessionInfo, GhidraSessionError>;

export interface GhidraRequestOptions {
  readonly decompileTimeoutSeconds?: number | null;
  readonly decompileMaxPayloadMiB?: number | null;
  readonly decompileReadAhead?: readonly string[];
  readonly valueFlowLimits?: NativeValueFlowLimits;
  readonly signal?: AbortSignal;
  readonly interrupt?: AbortSignal;
  readonly timeoutMs?: number;
  readonly limits?: GhidraAdmittedLimits;
  readonly onAdmitted?: (requestId: number, readAhead: number) => void;
}

export interface GhidraAdmittedLimits {
  readonly requestLimit: BridgeMaxRequestBytes;
  readonly replyLimit: BridgeMaxReplyBytes;
}

export type GhidraDiagnostic =
  | {
      readonly type: "launcher-output";
      readonly stream: "stdout" | "stderr";
      readonly bytes: number;
      readonly totalBytes: number;
    }
  | {
      readonly type: "launcher-exit";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }
  | { readonly type: "cleanup-incomplete"; readonly reason: string };

export interface GhidraClientOptions {
  readonly launcher: GhidraLauncher;
  readonly runId?: string;
  readonly diagnosticsDir?: string;
  readonly targetPath: string;
  readonly targetSha256: string;
  readonly intelHexTarget?: Extract<
    BinaryTarget,
    { format: "intel-hex-program" }
  >;
  readonly companionDsymSha256?: string | null;
  readonly existingProject?: boolean;
  readonly debugCompanion?: MachODebugCompanion;
  readonly checkpoint?: GhidraCheckpointSelection;
  readonly universalSlice?: UniversalMachOSlice;
  readonly universalContainerImport?: boolean;
  readonly checkpointSaveWait?: GhidraCheckpointSaveWait;
  readonly platform?: NodeJS.Platform;
  readonly transport?: GhidraTransportKind;
  readonly providerVersion: string;
  readonly profileDigest: string;
  readonly expectedLanguageId?: string;
  readonly expectedCompilerSpecId?: string;
  readonly expectedImageBase?: string;
  readonly expectedAnalysisThreads?: number;
  readonly startupTimeoutMs?: number;
  readonly readStartupTimeoutMs?: () => number;
  readonly cancelGrace?: GhidraCancelGrace;
  readonly onDiagnostic?: (event: GhidraDiagnostic) => void;
  readonly logger?: Logger;
  readonly readMemoryCgroup?: (options: {
    readonly retainFailedClose: (path: string, owner: OwnedFileHandle) => void;
  }) => Promise<LinuxCgroupMemoryState | undefined>;
  readonly bridgeMaxRequestBytes?: BridgeMaxRequestBytes;
  readonly bridgeMaxReplyBytes?: BridgeMaxReplyBytes;
}
