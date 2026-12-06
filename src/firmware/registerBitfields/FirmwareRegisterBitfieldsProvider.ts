import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import {
  FIRMWARE_REGISTER_BITFIELDS_BUDGETS,
  FIRMWARE_REGISTER_BITFIELDS_FORMAT,
  firmwareRegisterBitfieldsBudgetLimit,
  type BitfieldArchitecture,
  type FirmwareRegisterBitfieldsBudget,
  type FirmwareRegisterBitfieldsReport,
  type InspectFirmwareRegisterBitfieldsInput,
} from "../../domain/firmware/firmwareRegisterBitfields.js";
import { inspectFirmwareRegisterBitfieldsSteps } from "../../domain/firmware/firmwareRegisterBitfieldsParser.js";
import type { ParsedSvdBitfieldCatalog } from "../../domain/firmware/firmwareSvdBitfieldTypes.js";
import { parseSvdBitfieldCatalogSteps } from "../../domain/firmware/firmwareSvdPeripherals.js";
import { FIRMWARE_REGISTER_BITFIELDS_PROVIDER } from "../../domain/investigationProviders.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../../domain/parseFailure.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../../domain/parseFailureAnalysisError.js";
import { err, ok } from "../../domain/result.js";
import { xmlElementDepthConstraint } from "../../domain/xmlDocument.js";
import type { ExecutionOptions } from "../../ports/AnalysisProvider.js";
import type { FirmwareRegisterBitfieldsPort } from "../../ports/binaryDiagnostics/FirmwareRegisterBitfieldsPort.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { offlineArtifactFailureDialect } from "../../providers/offlineArtifactFailure.js";
import {
  ArtifactResourceScope,
  artifactFilePrimaryFacts,
  assertArtifactReadActive,
  closeArtifactResources,
  projectStableArtifactFailure,
  readAdmittedRange,
  withStableArtifactHandle,
  yieldArtifactRead,
  type StableArtifactFileSystem,
  type StableArtifactHandle,
} from "../../resources/index.js";

const OPERATION = "inspect_firmware_register_bitfields";
const LITERAL_TAIL_ALLOWANCE = 4096;

const minInstructionAlignment = (arch: BitfieldArchitecture): number =>
  arch === "arm-a32" || arch === "mips32le" ? 4 : 2;

const maxArchAddressExclusive = (arch: BitfieldArchitecture): bigint =>
  arch === "riscv64" ? 0x1_0000_0000_0000_0000n : 0x1_0000_0000n;

const bitfieldInputError = (spec: {
  readonly parameter: "base_address" | "scan_offset" | "svd_xml";
  readonly reason: "invalid_format" | "out_of_range";
  readonly message: string;
  readonly remediationAction: string;
  readonly maximum?: number;
}): AnalysisInputError =>
  new AnalysisInputError(
    OPERATION,
    {
      conformsToInputContract: true,
      userMessage: `Invalid ${spec.parameter} for ${OPERATION}: ${spec.message}`,
      remediationAction: spec.remediationAction,
      related: { parameters: [spec.parameter] },
    },
    [
      {
        path: [spec.parameter],
        reason: spec.reason,
        message: spec.message,
        ...(spec.maximum === undefined ? {} : { maximum: spec.maximum }),
      },
    ],
  );

const svdInputError = (
  failure: ParseFailureError<"malformed"> | ParseFailureError<"unsupported">,
): AnalysisInputError =>
  bitfieldInputError({
    parameter: "svd_xml",
    reason: "invalid_format",
    message: failure.message,
    remediationAction:
      "Pass a well-formed CMSIS-SVD XML document rooted at <device>, or omit svd_xml.",
  });

interface PreparedBitfieldsInputs {
  readonly baseAddress: bigint;
  readonly align: number;
  readonly maxAddrSpace: bigint;
  readonly svdCatalog: ParsedSvdBitfieldCatalog | null;
}

const loadSvdCatalogCooperative = async (
  input: InspectFirmwareRegisterBitfieldsInput,
  signal: AbortSignal | undefined,
): Promise<ParsedSvdBitfieldCatalog | null> => {
  if (input.svd_xml === undefined) return null;
  const steps = parseSvdBitfieldCatalogSteps({
    svdXml: input.svd_xml,
    maxXmlBytes: input.max_svd_xml_bytes,
    maxXmlNodes: input.max_svd_xml_nodes,
    maxExpandedChars: input.max_svd_expanded_chars,
  });
  while (true) {
    const next = steps.next();
    if (next.done) {
      if (next.value.ok) return next.value.value;
      if (next.value.error.kind === "limit") throw next.value.error;
      throw svdInputError(next.value.error);
    }
    await yieldArtifactRead(signal);
  }
};

const prepareBitfieldsInputs = async (
  input: InspectFirmwareRegisterBitfieldsInput,
  signal: AbortSignal | undefined,
): Promise<PreparedBitfieldsInputs> => {
  const align = minInstructionAlignment(input.architecture);
  if (input.scan_offset % align !== 0) {
    throw bitfieldInputError({
      parameter: "scan_offset",
      reason: "invalid_format",
      message: `scan_offset (${String(input.scan_offset)}) must be ${String(align)}-byte aligned for ${input.architecture}.`,
      remediationAction: `Pass a ${String(align)}-byte aligned scan_offset, then retry.`,
    });
  }
  const baseAddress = BigInt(input.base_address);
  if (baseAddress % BigInt(align) !== 0n) {
    throw bitfieldInputError({
      parameter: "base_address",
      reason: "invalid_format",
      message: `base_address (${input.base_address}) must be ${String(align)}-byte aligned for ${input.architecture}.`,
      remediationAction: `Pass a ${String(align)}-byte aligned hex base_address, then retry.`,
    });
  }
  const maxAddrSpace = maxArchAddressExclusive(input.architecture);
  if (baseAddress >= maxAddrSpace) {
    throw bitfieldInputError({
      parameter: "base_address",
      reason: "out_of_range",
      message: `base_address (${input.base_address}) exceeds the ${input.architecture} address space.`,
      remediationAction: `Pass a hex base_address within the ${input.architecture} address space.`,
    });
  }
  if (baseAddress + BigInt(input.scan_offset) >= maxAddrSpace) {
    throw bitfieldInputError({
      parameter: "scan_offset",
      reason: "out_of_range",
      message: `base_address (${input.base_address}) + scan_offset (${String(input.scan_offset)}) exceeds the ${input.architecture} address space.`,
      remediationAction: `Reduce base_address or scan_offset so the starting instruction address fits the ${input.architecture} address space.`,
    });
  }
  const svdCatalog = await loadSvdCatalogCooperative(input, signal);
  return { baseAddress, align, maxAddrSpace, svdCatalog };
};

const readAndDecodeBitfieldsHandle = async (
  handle: StableArtifactHandle,
  input: InspectFirmwareRegisterBitfieldsInput,
  pre: PreparedBitfieldsInputs,
  signal: AbortSignal | undefined,
): Promise<FirmwareRegisterBitfieldsReport> => {
  assertArtifactReadActive(signal);
  if (handle.size < pre.align) {
    throw malformedInput(
      FIRMWARE_REGISTER_BITFIELDS_FORMAT,
      `Firmware file (${String(handle.size)} bytes) is shorter than one ${input.architecture} instruction (${String(pre.align)} bytes).`,
    );
  }
  if (input.scan_offset > 0 && handle.size - input.scan_offset < pre.align) {
    const maxOff =
      Math.floor((handle.size - pre.align) / pre.align) * pre.align;
    throw bitfieldInputError({
      parameter: "scan_offset",
      reason: "out_of_range",
      message: `scan_offset (${String(input.scan_offset)}) leaves fewer than ${String(pre.align)} bytes in the ${String(handle.size)}-byte file.`,
      remediationAction: `Pass an aligned scan_offset between 0 and ${String(maxOff)}.`,
      maximum: maxOff,
    });
  }

  const availableFromScan = Math.max(0, handle.size - input.scan_offset);
  const windowBytes = Math.min(availableFromScan, input.max_scan_bytes);
  const endMappedExclusive =
    pre.baseAddress + BigInt(input.scan_offset) + BigInt(windowBytes);
  if (endMappedExclusive > pre.maxAddrSpace) {
    throw bitfieldInputError({
      parameter: "base_address",
      reason: "out_of_range",
      message: `Examined range [${input.base_address} + ${String(input.scan_offset)}, +${String(windowBytes)} bytes) overflows the ${input.architecture} address space.`,
      remediationAction: `Lower base_address or max_scan_bytes so all examined instruction bytes fit within the ${input.architecture} address space.`,
    });
  }

  const tailEnd = Math.min(
    handle.size,
    input.scan_offset + windowBytes + LITERAL_TAIL_ALLOWANCE,
  );
  const totalReadLen = tailEnd - input.scan_offset;
  const combinedSlice =
    input.scan_offset === 0
      ? handle.prefix.subarray(0, totalReadLen)
      : await readAdmittedRange(
          FIRMWARE_REGISTER_BITFIELDS_FORMAT,
          handle,
          input.scan_offset,
          totalReadLen,
        );
  const scanBytes = combinedSlice.subarray(0, windowBytes);
  const literalBytes = combinedSlice.subarray(windowBytes);

  const steps = inspectFirmwareRegisterBitfieldsSteps({
    artifactPath: input.path,
    artifactSha256: handle.sha256,
    artifactSizeBytes: handle.size,
    architecture: input.architecture,
    baseAddress: pre.baseAddress,
    scanOffset: input.scan_offset,
    scanBytes,
    literalBytes,
    maxScanBytes: input.max_scan_bytes,
    svdCatalog: pre.svdCatalog,
    maxOperations: input.max_operations,
    maxRepresentationBytes: input.max_representation_bytes,
  });

  while (true) {
    const next = steps.next();
    if (next.done) {
      if (!next.value.ok) throw next.value.error;
      return next.value.value;
    }
    await yieldArtifactRead(signal);
  }
};

/** Universal Micro-IR MMIO bitfield, RMW, and status-polling provider. */
export class FirmwareRegisterBitfieldsProvider implements FirmwareRegisterBitfieldsPort {
  readonly identity = FIRMWARE_REGISTER_BITFIELDS_PROVIDER;
  readonly #resources = new ArtifactResourceScope();
  readonly #fileSystem: StableArtifactFileSystem | undefined;

  constructor(options?: { readonly fileSystem?: StableArtifactFileSystem }) {
    this.#fileSystem = options?.fileSystem;
  }

  close(): Promise<void> {
    return closeArtifactResources(
      () => this.#resources.close(),
      FIRMWARE_REGISTER_BITFIELDS_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectFirmwareRegisterBitfieldsInput,
    options?: ExecutionOptions,
  ) {
    let completed: FirmwareRegisterBitfieldsReport | undefined;
    let observed:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    const desiredPrefix =
      input.scan_offset + input.max_scan_bytes + LITERAL_TAIL_ALLOWANCE;

    try {
      return await this.#resources.run(async () => {
        assertArtifactReadActive(options?.signal);
        const pre = await prepareBitfieldsInputs(input, options?.signal);
        const report =
          await withStableArtifactHandle<FirmwareRegisterBitfieldsReport>(
            input.path,
            input.max_file_bytes,
            {
              signal: options?.signal,
              ...(this.#fileSystem === undefined
                ? {}
                : { fileSystem: this.#fileSystem }),
              resourceScope: this.#resources,
              retainBytes: (size) =>
                input.scan_offset === 0 ? Math.min(size, desiredPrefix) : 0,
              onIdentity: (id) => {
                observed = id;
              },
              onVerifiedResult: (val) => {
                completed = val;
              },
            },
            (handle) =>
              readAndDecodeBitfieldsHandle(handle, input, pre, options?.signal),
          );
        return ok(report);
      });
    } catch (cause) {
      return err(bitfieldsFailure(cause, input, observed, completed));
    }
  }
}

const withBudgetReq = (
  parameter: FirmwareRegisterBitfieldsBudget,
  effectiveValue: number,
  required: number | bigint | undefined,
) => ({
  ...firmwareRegisterBitfieldsBudgetLimit(parameter, effectiveValue),
  ...(typeof required === "number" &&
  required <= FIRMWARE_REGISTER_BITFIELDS_BUDGETS[parameter].maximum
    ? { required_value: required }
    : {}),
});

const recogniseBitfieldLimit = (failure: unknown) => {
  const depth = xmlElementDepthConstraint(OPERATION, undefined, failure);
  if (depth !== undefined) return depth;
  if (isParseLimit(failure, "cmsis-svd")) {
    const { name, maximum, required } = failure.failure.limit;
    if (name === "max_svd_xml_bytes") {
      return parseLimitConstraint(OPERATION, "memory", failure, {
        retryable: false,
        limit: withBudgetReq("max_svd_xml_bytes", maximum, required),
      });
    }
    if (name === "max_svd_expanded_chars") {
      return parseLimitConstraint(OPERATION, "memory", failure, {
        retryable: false,
        limit: withBudgetReq("max_svd_expanded_chars", maximum, required),
      });
    }
    return parseLimitConstraint(OPERATION, "capacity", failure, {
      retryable: false,
      limit: withBudgetReq("max_svd_xml_nodes", maximum, required),
    });
  }
  if (isParseLimit(failure, FIRMWARE_REGISTER_BITFIELDS_FORMAT)) {
    const { name, maximum, required } = failure.failure.limit;
    if (name === "max_representation_bytes") {
      return parseLimitConstraint(OPERATION, "memory", failure, {
        retryable: false,
        limit: withBudgetReq("max_representation_bytes", maximum, required),
      });
    }
  }
  return undefined;
};

const bitfieldsFailure = (
  cause: unknown,
  input: InspectFirmwareRegisterBitfieldsInput,
  observed?: { readonly sha256: string; readonly bytes: number },
  completed?: FirmwareRegisterBitfieldsReport,
) => {
  const facts = artifactFilePrimaryFacts(cause);
  const primary = classifyProviderFailure(
    facts.cause,
    offlineArtifactFailureDialect(facts, {
      providerId: FIRMWARE_REGISTER_BITFIELDS_PROVIDER.id,
      operation: OPERATION,
      path: input.path,
      description: "firmware register bitfields",
      fallbackMessage: "Firmware register bitfield decoding failed.",
      recognise: recogniseBitfieldLimit,
      fileSize: (failure) => {
        const requiredBytes =
          failure.observedBytes === undefined
            ? undefined
            : failure.observedBytes <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(failure.observedBytes)
              : failure.observedBytes;
        return parseLimitConstraint(
          OPERATION,
          "file-size",
          decodeLimit(
            FIRMWARE_REGISTER_BITFIELDS_FORMAT,
            failure.message,
            {
              name: "max_file_bytes",
              maximum: input.max_file_bytes,
              ...(requiredBytes === undefined
                ? {}
                : { required: requiredBytes }),
            },
            { cause: failure },
          ),
          {
            retryable: false,
            limit: withBudgetReq(
              "max_file_bytes",
              input.max_file_bytes,
              requiredBytes,
            ),
          },
        );
      },
    }),
  );
  if (completed !== undefined) primary.retainPartialObservation(completed);
  return projectStableArtifactFailure(
    cause,
    primary,
    input.path,
    FIRMWARE_REGISTER_BITFIELDS_PROVIDER.id,
    OPERATION,
    observed,
  );
};
