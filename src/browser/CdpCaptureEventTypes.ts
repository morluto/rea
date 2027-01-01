import type { WebPageInspection } from "../domain/browserObservationSchemas.js";

export interface CapturedScript {
  readonly scriptId: string;
  readonly rawUrl: string;
  readonly url: string;
  readonly origin: string | null;
  readonly hash: string | null;
  readonly length: number | null;
  readonly isModule: boolean | null;
  readonly language: string | null;
  readonly sourceMapUrl: string | null;
  readonly sourceMapRawUrl: string | null;
  readonly executionContextKey: string | null;
  readonly frameId: string | null;
}

export type NetworkState = WebPageInspection["network"]["requests"][number];

export const CDP_CAPTURE_SCRIPT_METADATA_LIMITS = {
  retainedBytes: 8 * 1024 * 1024,
  scripts: 50_000,
} as const;
