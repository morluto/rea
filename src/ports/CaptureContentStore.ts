import type { Buffer } from "node:buffer";

import type { DesktopApplicationCapture } from "../domain/desktop/desktopCapture.js";
import type { DesktopPathState } from "../domain/desktop/desktopStateDiff.js";
import type { ArtifactResourceScope } from "../resources/index.js";

type Omission = DesktopApplicationCapture["state"]["omitted_content"][number];

export type RetainOutcome =
  | {
      readonly kind: "retained";
      readonly sha256: string;
      readonly size: number;
    }
  | { readonly kind: "omitted"; readonly reason: Omission["reason"] };

export interface CaptureContentStore {
  readonly directory: string;
  retain(
    path: string,
    expected: DesktopPathState,
    signal?: AbortSignal,
  ): Promise<RetainOutcome>;
  retainBytes(bytes: Buffer): Promise<RetainOutcome>;
  close(): Promise<void>;
  discard(): Promise<void>;
}

export interface DesktopCaptureStore extends CaptureContentStore {
  readonly files: number;
  readonly bytes: number;
  readonly omissions: readonly Omission[];
  readonly resourceScope: ArtifactResourceScope;
}
