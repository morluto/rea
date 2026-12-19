import type { ExecutionOptions } from "../AnalysisProvider.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import type { RELEASE_EXPOSURE_PROVIDER } from "../../domain/investigationProviders.js";
import type { ReleaseExposureScan } from "../../domain/releaseExposure.js";
import type { Result } from "../../domain/result.js";

export type ReleaseExposureTextVisitor = (
  text: string,
  location: string,
) => void;

export type ReleaseExposureScanVisitor = (scan: ReleaseExposureScan) => void;

export interface ReleaseExposurePort {
  readonly identity: typeof RELEASE_EXPOSURE_PROVIDER;
  inspect(
    input: { readonly path: string; readonly max_file_bytes?: number },
    options: ExecutionOptions | undefined,
    visitText: ReleaseExposureTextVisitor,
    visitInterruptedScan?: ReleaseExposureScanVisitor,
  ): Promise<Result<ReleaseExposureScan, AnalysisError>>;
  close(): Promise<void>;
}
