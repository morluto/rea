import { setImmediate as immediate } from "node:timers/promises";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import type {
  FirmwareLiteralPoolArchitecture,
  FirmwareMmioReport,
  InspectFirmwareMmioInput,
} from "../../domain/firmware/firmwareMmio.js";
import {
  EMPTY_SVD_PERIPHERAL_PROFILE,
  parseSvdPeripheralSpansSteps,
} from "../../domain/firmware/firmwareLiteralPoolRegions.js";
import { scanFirmwareLiteralPoolsSteps } from "../../domain/firmware/firmwareLiteralPoolScanner.js";
import { ok } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  assertArtifactReadActive,
  readStableArtifact,
  type ArtifactResourceScope,
} from "../../resources/index.js";
import { OPERATION, type MmioInspectionProgress } from "./mmioInspection.js";

const drainCooperativeSteps = async <T>(
  steps: Generator<"step", T, void>,
  signal: AbortSignal | undefined,
): Promise<T> => {
  let completed = false;
  try {
    assertArtifactReadActive(signal);
    let step = steps.next();
    while (!step.done) {
      assertArtifactReadActive(signal);
      await immediate(undefined, signal === undefined ? {} : { signal });
      assertArtifactReadActive(signal);
      step = steps.next();
    }
    completed = true;
    return step.value;
  } catch (cause) {
    assertArtifactReadActive(signal);
    throw cause;
  } finally {
    if (!completed) steps.return(undefined as never);
  }
};

/** Disassemble ARM Thumb/A32 and Xtensa literal-pool loads over the whole file. */
export const inspectLiteralPools = async (
  input: InspectFirmwareMmioInput & {
    readonly architecture: FirmwareLiteralPoolArchitecture;
  },
  options: ExecutionOptions | undefined,
  resources: ArtifactResourceScope,
  progress: MmioInspectionProgress,
) => {
  assertArtifactReadActive(options?.signal);
  const svdResult =
    input.svd_xml === undefined
      ? ok(EMPTY_SVD_PERIPHERAL_PROFILE)
      : await drainCooperativeSteps(
          parseSvdPeripheralSpansSteps(input.svd_xml, input.max_svd_xml_nodes),
          options?.signal,
        );
  if (!svdResult.ok) {
    if (svdResult.error.kind === "limit") throw svdResult.error;
    throw new AnalysisInputError(OPERATION, { cause: svdResult.error }, [
      {
        path: ["svd_xml"],
        reason: "invalid_format",
        message: svdResult.error.message,
      },
    ]);
  }

  const snapshot = await readStableArtifact(
    input.path,
    input.max_file_bytes,
    options?.signal,
    undefined,
    resources,
  );
  progress.observed = snapshot;
  assertArtifactReadActive(options?.signal);

  const parsed = await drainCooperativeSteps(
    scanFirmwareLiteralPoolsSteps({
      artifact: {
        path: input.path,
        sha256: snapshot.sha256,
        bytes: snapshot.bytes.length,
      },
      fileBytes: snapshot.bytes,
      architecture: input.architecture,
      baseAddressHex: input.base_address,
      scanOffset: input.scan_offset,
      maxScanBytes: input.max_scan_bytes,
      mmioOnly: input.mmio_only,
      maxRepresentationBytes: input.max_representation_bytes,
      svdSupplied: input.svd_xml !== undefined,
      svdProfile: svdResult.value,
    }),
    options?.signal,
  );
  if (!parsed.ok) {
    if ("kind" in parsed.error && parsed.error.kind === "input") {
      throw new AnalysisInputError(OPERATION, undefined, parsed.error.issues);
    }
    throw parsed.error;
  }
  const report: FirmwareMmioReport = parsed.value;
  progress.completed = report;
  assertArtifactReadActive(options?.signal);
  return report;
};
