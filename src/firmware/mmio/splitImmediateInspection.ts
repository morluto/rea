import type {
  FirmwareMmioReport,
  FirmwareSplitImmediateArchitecture,
  InspectFirmwareMmioInput,
} from "../../domain/firmware/firmwareMmio.js";
import {
  maxArchAddress,
  minimumMmioInstructionAlignment,
  parseFirmwareMmioSynthesis,
} from "../../domain/firmware/firmwareMmioSynthesisParser.js";
import { parseSvdPeripheralMap } from "../../domain/firmware/firmwareSvdPeripherals.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import type { ParseFailureError } from "../../domain/parseFailure.js";
import { ok } from "../../domain/result.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import {
  assertArtifactReadActive,
  readAdmittedRange,
  withStableArtifactHandle,
  type ArtifactResourceScope,
  type StableArtifactFileSystem,
} from "../../resources/index.js";
import { OPERATION, type MmioInspectionProgress } from "./mmioInspection.js";

const FORMAT = "firmware-mmio";

type SplitImmediateInput = InspectFirmwareMmioInput & {
  readonly architecture: FirmwareSplitImmediateArchitecture;
};

const svdXmlInputError = (
  cause: ParseFailureError<"malformed"> | ParseFailureError<"unsupported">,
): AnalysisInputError =>
  new AnalysisInputError(
    OPERATION,
    {
      cause,
      conformsToInputContract: true,
      userMessage: `Invalid svd_xml for ${OPERATION}: ${cause.failure.detail}`,
      remediationAction:
        "Pass well-formed CMSIS-SVD XML whose root element is <device> without DOCTYPE declarations in svd_xml, or omit svd_xml to disassemble split-immediate accesses without profile names, then retry.",
      related: { parameters: ["svd_xml"] },
    },
    [
      {
        path: ["svd_xml"],
        reason: "invalid_format",
        message: cause.failure.detail,
      },
    ],
  );

const alignmentInputError = (
  input: SplitImmediateInput,
  minAlign: number,
): AnalysisInputError => {
  const message = `scan_offset (${String(input.scan_offset)}) must be ${String(minAlign)}-byte aligned for ${input.architecture}.`;
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `Invalid scan_offset for ${OPERATION}: ${message}`,
      remediationAction: `Pass a ${String(minAlign)}-byte aligned scan_offset for ${input.architecture}, then retry.`,
      related: { parameters: ["scan_offset"] },
    },
    [
      {
        path: ["scan_offset"],
        reason: "invalid_format",
        message,
        observed: {
          scan_offset: input.scan_offset,
          architecture: input.architecture,
          required_alignment_bytes: minAlign,
        },
      },
    ],
  );
};

const addressRangeInputError = (
  input: SplitImmediateInput,
  baseAddress: bigint,
  maxAddress: bigint,
  minAlign: number,
): AnalysisInputError => {
  const baseExceeds = baseAddress > maxAddress;
  const message = baseExceeds
    ? `base_address (${input.base_address}) exceeds the ${input.architecture} address space (0x0..0x${maxAddress.toString(16)}).`
    : `base_address (${input.base_address}) + scan_offset (${String(input.scan_offset)}) overflows the ${input.architecture} address space.`;
  const field = baseExceeds ? "base_address" : "scan_offset";
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `Invalid address selection for ${OPERATION}: ${message}`,
      remediationAction: `Reduce base_address or scan_offset so at least one ${String(minAlign)}-byte instruction fits within 0x0..0x${maxAddress.toString(16)}, then retry.`,
      related: { parameters: ["base_address", "scan_offset"] },
    },
    [
      {
        path: [field],
        reason: "out_of_range",
        message,
        observed: {
          base_address: input.base_address,
          scan_offset: input.scan_offset,
          architecture: input.architecture,
        },
      },
    ],
  );
};

const scanOffsetRangeError = (
  input: SplitImmediateInput,
  fileBytes: number,
  minAlign: number,
): AnalysisInputError => {
  const maxOffset =
    fileBytes >= minAlign
      ? Math.floor((fileBytes - minAlign) / minAlign) * minAlign
      : null;
  const message =
    input.scan_offset >= fileBytes
      ? `Selected scan_offset (${String(input.scan_offset)}) starts at or beyond the end of the ${String(fileBytes)}-byte file.`
      : `Selected scan_offset (${String(input.scan_offset)}) leaves ${String(fileBytes - input.scan_offset)} byte(s) in the ${String(fileBytes)}-byte file; ${input.architecture} requires at least ${String(minAlign)} bytes.`;
  return new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `Invalid scan_offset for ${OPERATION}: ${message}`,
      remediationAction:
        maxOffset !== null
          ? `Pass a ${String(minAlign)}-byte aligned scan_offset between 0 and ${String(maxOffset)} for this ${String(fileBytes)}-byte file, then retry.`
          : `The ${String(fileBytes)}-byte file at ${input.path} is smaller than one ${String(minAlign)}-byte ${input.architecture} instruction; select the complete firmware image or verify architecture.`,
      related: { parameters: ["scan_offset"] },
    },
    [
      {
        path: ["scan_offset"],
        reason: "out_of_range",
        message,
        ...(maxOffset === null ? {} : { maximum: maxOffset }),
        observed: {
          scan_offset: input.scan_offset,
          file_bytes: fileBytes,
          required_instruction_bytes: minAlign,
        },
      },
    ],
  );
};

/** Disassemble split-immediate RISC-V, MIPS32, PowerPC and ARM64 accesses over the bounded scan slice. */
export const inspectSplitImmediate = async (
  input: SplitImmediateInput,
  options: ExecutionOptions | undefined,
  resources: ArtifactResourceScope,
  fileSystem: StableArtifactFileSystem | undefined,
  progress: MmioInspectionProgress,
) => {
  const minAlign = minimumMmioInstructionAlignment(input.architecture);
  const maxAddress = maxArchAddress(input.architecture);
  const baseAddress = BigInt(input.base_address);
  assertArtifactReadActive(options?.signal);
  if (input.scan_offset % minAlign !== 0) {
    throw alignmentInputError(input, minAlign);
  }
  const svdResult =
    input.svd_xml === undefined
      ? ok({ peripherals: [], skipped: [] })
      : parseSvdPeripheralMap(input.svd_xml, {
          maxXmlNodes: input.max_svd_xml_nodes,
          maxExpandedChars: input.max_svd_expanded_chars,
        });
  if (!svdResult.ok) {
    if (svdResult.error.kind === "limit") throw svdResult.error;
    throw svdXmlInputError(svdResult.error);
  }
  if (
    baseAddress > maxAddress ||
    baseAddress + BigInt(input.scan_offset) > maxAddress - BigInt(minAlign - 1)
  ) {
    throw addressRangeInputError(input, baseAddress, maxAddress, minAlign);
  }

  return withStableArtifactHandle<FirmwareMmioReport>(
    input.path,
    input.max_file_bytes,
    {
      signal: options?.signal,
      ...(fileSystem === undefined ? {} : { fileSystem }),
      resourceScope: resources,
      retainBytes: (size) =>
        input.scan_offset === 0 ? Math.min(size, input.max_scan_bytes) : 0,
      onIdentity: (identity) => {
        progress.observed = identity;
      },
      onVerifiedResult: (value) => {
        progress.completed = value;
      },
    },
    async (handle) => {
      assertArtifactReadActive(options?.signal);
      if (handle.size - input.scan_offset < minAlign && input.scan_offset > 0) {
        throw scanOffsetRangeError(input, handle.size, minAlign);
      }
      const scanSlice =
        input.scan_offset === 0
          ? handle.prefix
          : await readAdmittedRange(
              FORMAT,
              handle,
              input.scan_offset,
              Math.min(handle.size - input.scan_offset, input.max_scan_bytes),
            );
      assertArtifactReadActive(options?.signal);
      const parsed = parseFirmwareMmioSynthesis({
        artifact: {
          path: input.path,
          sha256: handle.sha256,
          bytes: handle.size,
        },
        architecture: input.architecture,
        baseAddressHex: input.base_address,
        scanOffset: input.scan_offset,
        maxScanBytes: input.max_scan_bytes,
        maxWindowInstructions: input.max_window_instructions,
        maxRepresentationBytes: input.max_representation_bytes,
        mmioOnly: input.mmio_only,
        scanBytes: scanSlice,
        svdSupplied: input.svd_xml !== undefined,
        svdPeripherals: svdResult.value.peripherals,
        svdSkipped: svdResult.value.skipped,
      });
      if (!parsed.ok) throw parsed.error;
      return parsed.value;
    },
  );
};
