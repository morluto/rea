import { boundedList } from "../boundedList.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { jsonValueByteLength } from "../jsonValueByteLength.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_REGISTER_BITFIELDS_FORMAT,
  formatBitfieldHex,
  type BitfieldArchitecture,
  type DecodedFieldEffect,
  type FirmwareRegisterBitfieldsReport,
  type TouchedSvdRegisterSlice,
} from "./firmwareRegisterBitfields.js";
import { decodeHardwareBitfieldEventsSteps } from "./firmwareRegisterBitfieldsDecoders.js";
import type { RawDecodedBitfieldEvent } from "./firmwareRegisterBitfieldsMicroIr.js";
import {
  appendAnomalyCharged,
  chargeRepBytes,
  escapedUtf8Bytes,
  hasArchitectureSvdCoverage,
  projectFieldEffectsSteps,
  resolveArchitectureSvdBinding,
  type EventAccumulator,
} from "./firmwareRegisterBitfieldsProjection.js";
import type { ParsedSvdBitfieldCatalog } from "./firmwareSvdBitfieldTypes.js";

export interface InspectFirmwareRegisterBitfieldsOptions {
  readonly artifactPath: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly architecture: BitfieldArchitecture;
  readonly baseAddress: bigint;
  readonly scanOffset: number;
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly maxScanBytes: number;
  readonly svdCatalog: ParsedSvdBitfieldCatalog | null;
  readonly maxOperations: number;
  readonly maxRepresentationBytes: number;
}

function* attributeSvdEventSteps(
  acc: EventAccumulator,
  ev: RawDecodedBitfieldEvent,
  coords: { readonly insnHex: string; readonly targetHex: string },
): Generator<
  "step",
  Result<
    {
      readonly peripheralName: string | null;
      readonly registerName: string | null;
      readonly decodedFields: DecodedFieldEffect[];
    },
    ParseFailureError<"limit">
  >,
  void
> {
  if (acc.svdCatalog === null) {
    return ok({ peripheralName: null, registerName: null, decodedFields: [] });
  }
  const binding = resolveArchitectureSvdBinding(
    acc.svdCatalog,
    acc.architecture,
    ev.targetAddress,
    ev.accessBytes,
  );
  if (binding === undefined) {
    return ok({ peripheralName: null, registerName: null, decodedFields: [] });
  }
  if (binding.ambiguous) {
    if (!acc.seenAmbiguous.has(binding.registerAddress)) {
      acc.seenAmbiguous.add(binding.registerAddress);
      const shown = binding.candidates.slice(0, 8).join(", ");
      const more =
        binding.candidates.length > 8
          ? `, +${String(binding.candidates.length - 8)} more`
          : "";
      const lim = appendAnomalyCharged(acc, {
        code: "ambiguous_svd_register_address",
        severity: "warning",
        instruction_address: coords.insnHex,
        target_address: coords.targetHex,
        detail: `Address ${coords.targetHex} matches multiple CMSIS-SVD register definitions (${shown}${more}); bitfield attribution remains null.`,
      });
      if (lim !== null) return err(lim);
    }
    return ok({ peripheralName: null, registerName: null, decodedFields: [] });
  }

  const { peripheralName, registerName } = binding.spec;
  const nameLim = chargeRepBytes(
    acc,
    escapedUtf8Bytes(peripheralName) + escapedUtf8Bytes(registerName),
  );
  if (nameLim !== null) return err(nameLim);

  const projected = yield* projectFieldEffectsSteps(acc, binding, ev, coords);
  if (!projected.ok) return projected;

  let touched = acc.touchedMap.get(binding.spec.address);
  if (touched === undefined) {
    const sliceLim = chargeRepBytes(
      acc,
      escapedUtf8Bytes(peripheralName) + escapedUtf8Bytes(registerName) + 96,
    );
    if (sliceLim !== null) return err(sliceLim);
    touched = {
      displayAddress: ev.targetAddress - BigInt(binding.byteLaneOffset),
      peripheralName,
      registerName,
      count: 0,
      fields: new Set(),
    };
    acc.touchedMap.set(binding.spec.address, touched);
  }
  touched.count += 1;
  for (const fn of projected.value.touchedNames) {
    if ((++acc.steps & 0x3ff) === 0) yield "step";
    if (!touched.fields.has(fn)) {
      const fnLim = chargeRepBytes(acc, escapedUtf8Bytes(fn) + 4);
      if (fnLim !== null) return err(fnLim);
      touched.fields.add(fn);
    }
  }
  return ok({
    peripheralName,
    registerName,
    decodedFields: projected.value.effects,
  });
}

function* recordDecodedOperationSteps(
  acc: EventAccumulator,
  ev: RawDecodedBitfieldEvent,
): Generator<"step", ParseFailureError<"limit"> | null, void> {
  const targetHex = formatBitfieldHex(ev.targetAddress);
  const insnHex = formatBitfieldHex(ev.instructionAddress);
  if (ev.kind === "status_poll_loop" && ev.hasTimeoutGuard === false) {
    const lim = appendAnomalyCharged(acc, {
      code: "unbounded_mmio_poll_loop",
      severity: "warning",
      instruction_address: insnHex,
      target_address: targetHex,
      detail: `Status polling loop at ${insnHex} spins on ${targetHex} (mask ${formatBitfieldHex(ev.polledMask ?? 0n)}) without an observed loop-exit timeout guard.`,
    });
    if (lim !== null) return lim;
  }

  const svdRes = yield* attributeSvdEventSteps(acc, ev, { insnHex, targetHex });
  if (!svdRes.ok) return svdRes.error;
  const opLim = chargeRepBytes(acc, 240);
  if (opLim !== null) return opLim;

  if (ev.kind === "read_modify_write") acc.rmwCount += 1;
  else if (ev.kind === "status_poll_loop") acc.pollCount += 1;

  const optHex = (v: bigint | null): string | null =>
    v === null ? null : formatBitfieldHex(v);
  acc.operations.push({
    operation_id: `op_${String(acc.operations.length)}`,
    kind: ev.kind,
    instruction_offset: ev.instructionOffset,
    instruction_address: insnHex,
    target_address: targetHex,
    peripheral_name: svdRes.value.peripheralName,
    register_name: svdRes.value.registerName,
    written_value: optHex(ev.writtenValue),
    set_mask: optHex(ev.setMask),
    cleared_mask: optHex(ev.clearedMask),
    polled_mask: optHex(ev.polledMask),
    poll_condition: ev.pollCondition,
    has_timeout_guard: ev.hasTimeoutGuard,
    decoded_fields: svdRes.value.decodedFields,
  });
  return null;
}

const buildTouchedSlices = (
  touchedMap: EventAccumulator["touchedMap"],
): TouchedSvdRegisterSlice[] => {
  const slices: TouchedSvdRegisterSlice[] = [];
  for (const info of touchedMap.values()) {
    slices.push({
      target_address: formatBitfieldHex(info.displayAddress),
      peripheral_name: info.peripheralName,
      register_name: info.registerName,
      access_count: info.count,
      touched_field_names: [...info.fields].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      ),
    });
  }
  slices.sort((a, b) => {
    if (b.access_count !== a.access_count)
      return b.access_count - a.access_count;
    const aa = BigInt(a.target_address);
    const ab = BigInt(b.target_address);
    return aa < ab ? -1 : aa > ab ? 1 : 0;
  });
  return slices;
};

const recordCoverageLimitations = (
  options: InspectFirmwareRegisterBitfieldsOptions,
  consumedBytes: number,
  truncatedOps: number,
  state: {
    readonly retainedOps: number;
    readonly coverageAcc: CoverageAccumulator;
    readonly limitations: string[];
  },
): number => {
  const availableFromOffset = Math.max(
    0,
    options.artifactSizeBytes - options.scanOffset,
  );
  if (consumedBytes < availableFromOffset) {
    const windowCapped = options.scanBytes.length < availableFromOffset;
    const unconsumedInWindow = options.scanBytes.length - consumedBytes;
    const msg = windowCapped
      ? unconsumedInWindow > 0
        ? `Examined ${String(consumedBytes)} of ${String(availableFromOffset)} available byte(s) from offset ${String(options.scanOffset)} within max_scan_bytes (${String(options.maxScanBytes)}); ${String(unconsumedInWindow)} trailing window byte(s) did not form a complete ${options.architecture} instruction.`
        : `Examined ${String(consumedBytes)} of ${String(availableFromOffset)} available byte(s) from offset ${String(options.scanOffset)} within max_scan_bytes (${String(options.maxScanBytes)}).`
      : `Skipped ${String(availableFromOffset - consumedBytes)} trailing byte(s) at offset ${String(options.scanOffset + consumedBytes)} that did not form a complete ${options.architecture} instruction.`;
    state.coverageAcc.recordOmission(msg);
    state.limitations.push(msg);
  }
  if (truncatedOps > 0) {
    const msg = `Retained ${String(state.retainedOps)} bitfield operation(s) up to max_operations; ${String(truncatedOps)} additional candidate operation(s) were omitted.`;
    state.coverageAcc.recordOmission(msg);
    state.limitations.push(msg);
  }
  if (
    options.svdCatalog !== null &&
    options.svdCatalog.unresolvedDerivedFrom.length > 0
  ) {
    const sample = boundedList(options.svdCatalog.unresolvedDerivedFrom, 8);
    state.limitations.push(
      `Skipped ${String(options.svdCatalog.unresolvedDerivedFrom.length)} unresolved or cyclic CMSIS-SVD derivedFrom reference(s): ${sample.items.join(", ")}.`,
    );
  }
  return availableFromOffset;
};

const assembleBitfieldsReport = (
  options: InspectFirmwareRegisterBitfieldsOptions,
  acc: EventAccumulator,
  bounds: { readonly consumedBytes: number; readonly truncatedOps: number },
): Result<FirmwareRegisterBitfieldsReport, ParseFailureError<"limit">> => {
  const touchedSvdRegisters = buildTouchedSlices(acc.touchedMap);
  const coverageAcc = new CoverageAccumulator().recordComplete();
  const limitations: string[] = [
    "Universal Micro-IR bitfield decoding tracks intra-window register dataflow and touch-only CMSIS-SVD register slices; indirect pointer tables, DMA descriptor writes, and cross-function register state are not resolved.",
  ];
  const availableFromOffset = recordCoverageLimitations(
    options,
    bounds.consumedBytes,
    bounds.truncatedOps,
    { retainedOps: acc.operations.length, coverageAcc, limitations },
  );

  const report: FirmwareRegisterBitfieldsReport = {
    artifact: {
      path: options.artifactPath,
      sha256: options.artifactSha256,
      size_bytes: options.artifactSizeBytes,
    },
    architecture: options.architecture,
    base_address: formatBitfieldHex(options.baseAddress),
    scan_range: {
      start: options.scanOffset,
      end: options.scanOffset + bounds.consumedBytes,
    },
    coverage: {
      status: coverageAcc.finalizeKnown(),
      examined_bytes: bounds.consumedBytes,
      available_from_offset_bytes: availableFromOffset,
    },
    svd_slicing: {
      supplied: options.svdCatalog !== null,
      total_svd_registers_parsed: options.svdCatalog?.totalRegistersParsed ?? 0,
      touched_svd_registers_retained: touchedSvdRegisters.length,
    },
    operations: acc.operations,
    touched_svd_registers: touchedSvdRegisters,
    anomalies: acc.anomalies,
    counts: {
      operation_count: acc.operations.length,
      rmw_operation_count: acc.rmwCount,
      poll_loop_count: acc.pollCount,
      touched_register_count: touchedSvdRegisters.length,
      anomaly_count: acc.anomalies.length,
    },
    limitations,
  };

  const repBytes = jsonValueByteLength(report);
  if (repBytes > options.maxRepresentationBytes) {
    return err(
      decodeLimit(
        FIRMWARE_REGISTER_BITFIELDS_FORMAT,
        `Bitfield report requires ${String(repBytes)} UTF-8 bytes, exceeding max_representation_bytes (${String(options.maxRepresentationBytes)}).`,
        {
          name: "max_representation_bytes",
          maximum: options.maxRepresentationBytes,
          required: repBytes,
        },
      ),
    );
  }
  return ok(report);
};

export function* inspectFirmwareRegisterBitfieldsSteps(
  options: InspectFirmwareRegisterBitfieldsOptions,
): Generator<
  "step",
  Result<FirmwareRegisterBitfieldsReport, ParseFailureError<"limit">>,
  void
> {
  const decoded = yield* decodeHardwareBitfieldEventsSteps({
    architecture: options.architecture,
    scanBytes: options.scanBytes,
    literalBytes: options.literalBytes,
    scanOffset: options.scanOffset,
    baseAddress: options.baseAddress,
    maxOperations: options.maxOperations,
    hasExplicitSvdAddress: (addr) =>
      options.svdCatalog !== null &&
      hasArchitectureSvdCoverage(
        options.svdCatalog,
        options.architecture,
        addr,
      ),
  });
  yield "step";

  const acc: EventAccumulator = {
    architecture: options.architecture,
    operations: [],
    anomalies: [],
    seenAmbiguous: new Set(),
    touchedMap: new Map(),
    svdCatalog: options.svdCatalog,
    maxRepresentationBytes: options.maxRepresentationBytes,
    estimatedRepBytes: 640 + escapedUtf8Bytes(options.artifactPath) * 2,
    rmwCount: 0,
    pollCount: 0,
    steps: 0,
  };
  const truncatedOps = decoded.omittedEvents;
  for (let i = 0; i < decoded.events.length; i += 1) {
    if ((++acc.steps & 0x3ff) === 0) yield "step";
    const lim = yield* recordDecodedOperationSteps(acc, decoded.events[i]!);
    if (lim !== null) return err(lim);
  }
  yield "step";

  return assembleBitfieldsReport(options, acc, {
    consumedBytes: decoded.consumedBytes,
    truncatedOps,
  });
}

export const inspectFirmwareRegisterBitfields = (
  options: InspectFirmwareRegisterBitfieldsOptions,
): Result<FirmwareRegisterBitfieldsReport, ParseFailureError<"limit">> => {
  const gen = inspectFirmwareRegisterBitfieldsSteps(options);
  while (true) {
    const step = gen.next();
    if (step.done) return step.value;
  }
};
