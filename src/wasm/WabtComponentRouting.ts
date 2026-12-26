import type { FileHandle } from "node:fs/promises";
import {
  unsupportedTarget,
  type AnalysisTargetFailureError,
} from "../domain/analysisErrorCore.js";
import {
  isWasmComponent,
  readWasmPreamble,
} from "../domain/wasm/wasmPreamble.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  assertArtifactReadActive,
  withArtifactRegularFile,
  type ArtifactResourceScope,
} from "../resources/index.js";
import { wabtFailureDialect } from "./WabtFailures.js";

export const wasmComponentSelected = (
  path: string,
): AnalysisTargetFailureError =>
  unsupportedTarget(
    "inspect_wasm_artifact",
    path,
    "wasm",
    "WebAssembly component (layer 1), not a core module; WABT decodes core modules only",
    { field: "layer", related: { operations: ["inspect_wasm_component"] } },
  );

const probeHeader = async (file: FileHandle): Promise<boolean> => {
  try {
    const header = Buffer.alloc(8);
    const { bytesRead } = await file.read(header, 0, header.length, 0);
    return isWasmComponent(readWasmPreamble(header.subarray(0, bytesRead)));
  } catch (cause: unknown) {
    void cause;
    return false;
  }
};

export const rejectWasmComponent = async (
  path: string,
  scope: ArtifactResourceScope,
  signal?: AbortSignal,
): Promise<void> => {
  let component: boolean;
  try {
    component = await withArtifactRegularFile(
      path,
      scope,
      signal,
      async ({ handle }) => {
        const selected = await probeHeader(handle);
        assertArtifactReadActive(signal);
        return selected;
      },
    );
  } catch (cause: unknown) {
    if (
      cause instanceof ArtifactFileCleanupFailure ||
      (cause instanceof ArtifactReaderFailure && cause.reason === "cancelled")
    )
      throw classifyProviderFailure(
        cause,
        wabtFailureDialect("artifact", path),
      );
    assertArtifactReadActive(signal);
    return;
  }
  assertArtifactReadActive(signal);
  if (component) throw wasmComponentSelected(path);
};
