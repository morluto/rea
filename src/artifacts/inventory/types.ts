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

/** Inventory entry bound to the live reader that enumerated it during a scoped scan. */
export interface ArtifactInventoryBoundEntry {
  readonly reader: ArtifactReader;
  readonly entry: ArtifactEntry;
}

/** Root-level native header identity and malformed-PE facts resolved by inventory classification. */
export interface ArtifactInventoryRootNativeFacts {
  readonly nativeFormat: "elf" | "mach-o" | "mach-o-universal" | "pe" | null;
  readonly malformedPe: boolean;
}

/** Borrowed live-reader access valid only for the duration of a scoped inventory consumer. */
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

/** Options shared by artifact inventory scans. */
export interface ArtifactInventoryOptions {
  /** Optional acquisition bounds; exhaustion retains a partial inventory. */
  readonly acquisitionLimits?:
    | {
        readonly maximumEntries: number;
        readonly maximumBytes: number;
      }
    | undefined;
  readonly readerLimits?: ArtifactReaderLimits | undefined;
  /** Explicit caller settings to record separately from effective limits. */
  readonly requestedReaderLimits?: ArtifactReaderLimitsInput | undefined;
  readonly resourceScope: ArtifactResourceScope;
  /** Identity of a previously admitted file root; directory roots have no file digest. */
  readonly expectedRootSha256?: string | undefined;
  /** Independently selected root spelling used only for ASAR companion lookup. */
  readonly selectedPath?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly integrity?: ArtifactIntegrityPolicyName | undefined;
  readonly environment?: Readonly<NodeJS.ProcessEnv> | undefined;
  /** ASAR header/index admission resolved from the owner's environment; default when absent. */
  readonly asarHeaderAdmission?: AsarHeaderAdmission | undefined;
  /**
   * Caller inputs when the target was explicitly selected as an ESP flash
   * image; detection with defaults applies otherwise.
   */
  readonly espFlashSelection?: EspFlashSelection | undefined;
  /**
   * A root format the caller named because its bytes do not identify it;
   * byte classification applies otherwise.
   */
  readonly selectedRootFormat?: CallerSelectedRootFormat | undefined;
  /** Optional regular-file byte cap enforced before hashing a file root. */
  readonly maxRootFileBytes?: number | undefined;
  /** Retain an open regular-file root descriptor through a scoped member consumer. */
  readonly retainRootSource?: boolean | undefined;
  /** Invoked once root admission/hashing completes before any container reader opens. */
  readonly onRootAdmitted?: (() => void) | undefined;
}
