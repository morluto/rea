import type { CaptureDecoderHeap } from "../../config/captureDecoderHeap.js";
import type { InspectWebNetworkCaptureInput } from "../../domain/webNetworkCapture.js";

export interface HistoricalCaptureFormatAdapter {
  readonly format: InspectWebNetworkCaptureInput["format"];
  readonly limitations?: readonly string[];
  readonly heap?: CaptureDecoderHeap;
  readonly identity: {
    readonly id: string;
    readonly name: string;
    readonly version: string;
  };
  snapshotConfiguration?(): HistoricalCaptureFormatAdapter;
  command(
    requestPath: string,
    runtimePath: string,
  ): Promise<{
    command: string;
    arguments: readonly string[];
    memoryLimitBytes?: number;
  }>;
}
