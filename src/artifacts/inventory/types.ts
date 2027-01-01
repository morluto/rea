import type { EspFlashSelection } from "../../domain/firmware/espFlashLocation.js";
import type { CallerSelectedRootFormat } from "../../domain/targetFormats.js";
import type { ArtifactIntegrityPolicyName } from "../../domain/artifactIntegrityPolicy.js";
import type { AsarHeaderAdmission } from "../../config/asarHeaderAdmission.js";
import type {
  ArtifactCleanupAttempt,
  ArtifactEntry,
  ArtifactReader,
  ArtifactResourceScope,
} from "../../resources/index.js";
import type {
  ArtifactReaderLimits,
  ArtifactReaderLimitsInput,
} from "../../domain/artifactReaderLimits.js";

export interface ArtifactInventoryBoundEntry {
  readonly reader: ArtifactReader;
  readonly entry: ArtifactEntry;
}

export interface ArtifactInventoryRootNativeFacts {
  readonly nativeFormat: "elf" | "mach-o" | "mach-o-universal" | "pe" | null;
  readonly malformedPe: boolean;
}

export interface ArtifactInventoryMemberAccess {
  readonly entryForOccurrence: (
    occurrenceId: string,
  ) => ArtifactInventoryBoundEntry | undefined;
  readonly rootNativeFacts?: ArtifactInventoryRootNativeFacts | undefined;
  readonly rootSize?: number | undefined;
  readonly readRootBytes?:
    | ((maximumBytes: number, signal?: AbortSignal) => Promise<Buffer>)
    | undefined;
  readonly readRootRange?:
    | ((
        offset: number,
        length: number,
        signal?: AbortSignal,
      ) => Promise<Buffer>)
    | undefined;
  readonly releaseResources: () => Promise<
    Extract<ArtifactCleanupAttempt, { kind: "failed" }>[]
  >;
}

import type { JvmClassMetadata } from "../../domain/formatMetadata/jvmClassMetadata.js";

export interface ArtifactInventoryOptions {
  readonly acquisitionLimits?:
    | {
        readonly maximumEntries: number;
        readonly maximumBytes: number;
        readonly whenExceeded?: "record" | "fail";
      }
    | undefined;
  readonly readerLimits?: ArtifactReaderLimits | undefined;
  readonly requestedReaderLimits?: ArtifactReaderLimitsInput | undefined;
  readonly resourceScope: ArtifactResourceScope;
  readonly expectedRootSha256?: string | undefined;
  readonly admittedJvmClass?: JvmClassMetadata | undefined;
  readonly selectedPath?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly integrity?: ArtifactIntegrityPolicyName | undefined;
  readonly environment?: Readonly<NodeJS.ProcessEnv> | undefined;
  readonly asarHeaderAdmission?: AsarHeaderAdmission | undefined;
  readonly espFlashSelection?: EspFlashSelection | undefined;
  readonly selectedRootFormat?: CallerSelectedRootFormat | undefined;
  readonly maxRootFileBytes?: number | undefined;
  readonly retainRootSource?: boolean | undefined;
  readonly onRootAdmitted?: (() => void) | undefined;
}
