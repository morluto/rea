import { CoverageAccumulator } from "../coverageAccumulator.js";
import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_REGISTER_BITFIELDS_FORMAT,
  formatBitfieldHex,
  type BitfieldAnomaly,
  type BitfieldArchitecture,
  type DecodedFieldEffect,
  type FirmwareRegisterBitfieldsReport,
  type RegisterBitfieldOperation,
  type TouchedSvdRegisterSlice,
} from "./firmwareRegisterBitfields.js";
import { decodeHardwareBitfieldEvents } from "./firmwareRegisterBitfieldsDecoders.js";
import type { RawDecodedBitfieldEvent } from "./firmwareRegisterBitfieldsMicroIr.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";

const maskForField = (lsb: number, msb: number): number => {
  const width = msb - lsb + 1;
  return width >= 32 ? 0xffff_ffff : (((1 << width) - 1) << lsb) >>> 0;
};

interface ProjectionContext {
  readonly spec: SvdRegisterBitfieldSpec;
  readonly insnHex: string;
  readonly targetHex: string;
  readonly anomalies: BitfieldAnomaly[];
}

const projectDirectWriteEffects = (
  ctx: ProjectionContext,
  writtenValue: number,
): {
  readonly effects: DecodedFieldEffect[];
  readonly touchedNames: string[];
} => {
  const effects: DecodedFieldEffect[] = [];
  const touchedNames: string[] = [];
  const val = writtenValue >>> 0;
  const stray = (val & ~ctx.spec.definedMask) >>> 0;
  if (ctx.spec.fields.length > 0 && stray !== 0) {
    ctx.anomalies.push({
      code: "reserved_bits_modified",
      severity: "warning",
      instruction_address: ctx.insnHex,
      target_address: ctx.targetHex,
      detail: `Write ${formatBitfieldHex(BigInt(val))} to ${ctx.spec.peripheralName}.${ctx.spec.registerName} sets undeclared/reserved bitmask ${formatBitfieldHex(BigInt(stray))}.`,
    });
  }
  for (const f of ctx.spec.fields) {
    const fieldVal = ((val & maskForField(f.lsb, f.msb)) >>> f.lsb) >>> 0;
    if (fieldVal === 0) continue;
    touchedNames.push(f.name);
    if (f.access === "read-only") {
      ctx.anomalies.push({
        code: "write_to_read_only_bitfield",
        severity: "error",
        instruction_address: ctx.insnHex,
        target_address: ctx.targetHex,
        detail: `Direct write at ${ctx.insnHex} writes non-zero value ${formatBitfieldHex(BigInt(fieldVal))} into read-only bitfield ${ctx.spec.peripheralName}.${ctx.spec.registerName}.${f.name}.`,
      });
    }
    effects.push({
      field_name: f.name,
      bit_range: `[${String(f.msb)}:${String(f.lsb)}]`,
      action: "write_value",
      numeric_value: formatBitfieldHex(BigInt(fieldVal)),
      enumerated_name: f.enums.get(fieldVal) ?? null,
    });
  }
  return { effects, touchedNames };
};

const projectRmwEffects = (
  ctx: ProjectionContext,
  setMask: number,
  clearedMask: number,
): {
  readonly effects: DecodedFieldEffect[];
  readonly touchedNames: string[];
} => {
  const effects: DecodedFieldEffect[] = [];
  const touchedNames: string[] = [];
  const combined = (setMask | clearedMask) >>> 0;
  const stray = (combined & ~ctx.spec.definedMask) >>> 0;
  if (ctx.spec.fields.length > 0 && stray !== 0) {
    ctx.anomalies.push({
      code: "reserved_bits_modified",
      severity: "warning",
      instruction_address: ctx.insnHex,
      target_address: ctx.targetHex,
      detail: `Read-modify-write on ${ctx.spec.peripheralName}.${ctx.spec.registerName} alters undeclared/reserved bitmask ${formatBitfieldHex(BigInt(stray))}.`,
    });
  }
  for (const f of ctx.spec.fields) {
    const m = maskForField(f.lsb, f.msb);
    const fSet = ((setMask & m) >>> f.lsb) >>> 0;
    const fClr = ((clearedMask & m) >>> f.lsb) >>> 0;
    if (fSet === 0 && fClr === 0) continue;
    touchedNames.push(f.name);
    if (f.access === "read-only") {
      ctx.anomalies.push({
        code: "write_to_read_only_bitfield",
        severity: "error",
        instruction_address: ctx.insnHex,
        target_address: ctx.targetHex,
        detail: `Read-modify-write at ${ctx.insnHex} modifies read-only bitfield ${ctx.spec.peripheralName}.${ctx.spec.registerName}.${f.name}.`,
      });
    }
    effects.push({
      field_name: f.name,
      bit_range: `[${String(f.msb)}:${String(f.lsb)}]`,
      action: fSet !== 0 ? "set_bits" : "clear_bits",
      numeric_value: formatBitfieldHex(BigInt(fSet !== 0 ? fSet : fClr)),
      enumerated_name: f.enums.get(fSet !== 0 ? fSet : 0) ?? null,
    });
  }
  return { effects, touchedNames };
};

const projectPollEffects = (
  spec: SvdRegisterBitfieldSpec,
  polledMask: number,
): {
  readonly effects: DecodedFieldEffect[];
  readonly touchedNames: string[];
} => {
  const effects: DecodedFieldEffect[] = [];
  const touchedNames: string[] = [];
  const pollM = polledMask >>> 0;
  for (const f of spec.fields) {
    const hit = ((pollM & maskForField(f.lsb, f.msb)) >>> f.lsb) >>> 0;
    if (hit === 0) continue;
    touchedNames.push(f.name);
    effects.push({
      field_name: f.name,
      bit_range: `[${String(f.msb)}:${String(f.lsb)}]`,
      action: "poll_mask",
      numeric_value: formatBitfieldHex(BigInt(hit)),
      enumerated_name: f.enums.get(hit) ?? null,
    });
  }
  return { effects, touchedNames };
};

const projectFieldEffects = (
  spec: SvdRegisterBitfieldSpec,
  ev: RawDecodedBitfieldEvent,
  anomalies: BitfieldAnomaly[],
): {
  readonly effects: DecodedFieldEffect[];
  readonly touchedNames: string[];
} => {
  const ctx: ProjectionContext = {
    spec,
    insnHex: formatBitfieldHex(ev.instructionAddress),
    targetHex: formatBitfieldHex(ev.targetAddress),
    anomalies,
  };
  if (ev.kind === "direct_constant_write" && ev.writtenValue !== null) {
    return projectDirectWriteEffects(ctx, ev.writtenValue);
  }
  if (ev.kind === "read_modify_write") {
    return projectRmwEffects(ctx, ev.setMask ?? 0, ev.clearedMask ?? 0);
  }
  if (ev.kind === "status_poll_loop" && ev.polledMask !== null) {
    return projectPollEffects(spec, ev.polledMask);
  }
  return { effects: [], touchedNames: [] };
};

export interface InspectFirmwareRegisterBitfieldsOptions {
  readonly artifactPath: string;
  readonly artifactSha256: string;
  readonly artifactSizeBytes: number;
  readonly architecture: BitfieldArchitecture;
  readonly baseAddress: bigint;
  readonly scanOffset: number;
  readonly scanBytes: Buffer;
  readonly literalBytes: Buffer;
  readonly truncatedByScanBudget: boolean;
  readonly svdCatalog: ParsedSvdBitfieldCatalog | null;
  readonly maxOperations: number;
  readonly maxRepresentationBytes: number;
}

interface EventAccumulator {
  readonly operations: RegisterBitfieldOperation[];
  readonly anomalies: BitfieldAnomaly[];
  readonly seenAmbiguous: Set<bigint>;
  readonly touchedMap: Map<
    bigint,
    {
      readonly peripheralName: string;
      readonly registerName: string;
      count: number;
      readonly fields: Set<string>;
    }
  >;
  readonly svdCatalog: ParsedSvdBitfieldCatalog | null;
  readonly maxRepresentationBytes: number;
  estimatedRepBytes: number;
  rmwCount: number;
  pollCount: number;
}

const chargeRepBytes = (
  acc: EventAccumulator,
  delta: number,
): ParseFailureError<"limit"> | null => {
  const next = acc.estimatedRepBytes + delta;
  if (next > acc.maxRepresentationBytes) {
    return decodeLimit(
      FIRMWARE_REGISTER_BITFIELDS_FORMAT,
      `Bitfield report requires at least ${String(next)} UTF-8 bytes, exceeding max_representation_bytes (${String(acc.maxRepresentationBytes)}).`,
      {
        name: "max_representation_bytes",
        maximum: acc.maxRepresentationBytes,
        required: next,
      },
    );
  }
  acc.estimatedRepBytes = next;
  return null;
};

const attributeSvdEvent = (
  acc: EventAccumulator,
  ev: RawDecodedBitfieldEvent,
  insnHex: string,
  targetHex: string,
): Result<
  {
    readonly peripheralName: string | null;
    readonly registerName: string | null;
    readonly decodedFields: DecodedFieldEffect[];
  },
  ParseFailureError<"limit">
> => {
  const svdEntry = acc.svdCatalog?.byAddress.get(ev.targetAddress);
  if (svdEntry === undefined) {
    return ok({ peripheralName: null, registerName: null, decodedFields: [] });
  }
  if (svdEntry.ambiguous) {
    if (!acc.seenAmbiguous.has(ev.targetAddress)) {
      acc.seenAmbiguous.add(ev.targetAddress);
      let candChars = 0;
      for (const c of svdEntry.candidates) {
        candChars += Buffer.byteLength(c, "utf8") + 2;
      }
      const lim = chargeRepBytes(acc, candChars + 180);
      if (lim !== null) return err(lim);
      acc.anomalies.push({
        code: "ambiguous_svd_register_address",
        severity: "warning",
        instruction_address: insnHex,
        target_address: targetHex,
        detail: `Address ${targetHex} matches multiple CMSIS-SVD register definitions (${svdEntry.candidates.join(", ")}); bitfield attribution remains null.`,
      });
    }
    return ok({ peripheralName: null, registerName: null, decodedFields: [] });
  }

  const peripheralName = svdEntry.spec.peripheralName;
  const registerName = svdEntry.spec.registerName;
  const projected = projectFieldEffects(svdEntry.spec, ev, acc.anomalies);
  const lim = chargeRepBytes(
    acc,
    Buffer.byteLength(peripheralName, "utf8") +
      Buffer.byteLength(registerName, "utf8") +
      projected.effects.length * 140,
  );
  if (lim !== null) return err(lim);

  let touched = acc.touchedMap.get(ev.targetAddress);
  if (touched === undefined) {
    touched = { peripheralName, registerName, count: 0, fields: new Set() };
    acc.touchedMap.set(ev.targetAddress, touched);
  }
  touched.count += 1;
  for (const fn of projected.touchedNames) touched.fields.add(fn);
  return ok({
    peripheralName,
    registerName,
    decodedFields: projected.effects,
  });
};

const recordDecodedOperation = (
  acc: EventAccumulator,
  ev: RawDecodedBitfieldEvent,
): ParseFailureError<"limit"> | null => {
  const targetHex = formatBitfieldHex(ev.targetAddress);
  const insnHex = formatBitfieldHex(ev.instructionAddress);
  if (ev.kind === "status_poll_loop" && ev.hasTimeoutGuard === false) {
    const detail = `Status polling loop at ${insnHex} spins on ${targetHex} (mask ${formatBitfieldHex(BigInt(ev.polledMask ?? 0))}) without an observed loop counter decrement.`;
    const lim = chargeRepBytes(acc, detail.length + 128);
    if (lim !== null) return lim;
    acc.anomalies.push({
      code: "unbounded_mmio_poll_loop",
      severity: "warning",
      instruction_address: insnHex,
      target_address: targetHex,
      detail,
    });
  }

  const svdRes = attributeSvdEvent(acc, ev, insnHex, targetHex);
  if (!svdRes.ok) return svdRes.error;
  const opLim = chargeRepBytes(acc, 240);
  if (opLim !== null) return opLim;

  if (ev.kind === "read_modify_write") acc.rmwCount += 1;
  else if (ev.kind === "status_poll_loop") acc.pollCount += 1;

  const optHex = (v: number | null) =>
    v === null ? null : formatBitfieldHex(BigInt(v >>> 0));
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
};

const buildTouchedSlices = (
  touchedMap: EventAccumulator["touchedMap"],
): TouchedSvdRegisterSlice[] => {
  const slices: TouchedSvdRegisterSlice[] = [];
  for (const [addr, info] of touchedMap) {
    slices.push({
      target_address: formatBitfieldHex(addr),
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

const assembleBitfieldsReport = (
  options: InspectFirmwareRegisterBitfieldsOptions,
  acc: EventAccumulator,
  truncatedOps: number,
): Result<FirmwareRegisterBitfieldsReport, ParseFailureError<"limit">> => {
  const touchedSvdRegisters = buildTouchedSlices(acc.touchedMap);
  const coverageAcc = new CoverageAccumulator().recordComplete();
  const limitations: string[] = [
    "Universal Micro-IR bitfield decoding tracks intra-window register dataflow and touch-only CMSIS-SVD register slices; indirect pointer tables, DMA descriptor writes, and cross-function register state are not resolved.",
  ];
  const availableFromOffset = Math.max(
    0,
    options.artifactSizeBytes - options.scanOffset,
  );
  if (options.truncatedByScanBudget) {
    const msg = `Scanned ${String(options.scanBytes.length)} of ${String(availableFromOffset)} available byte(s) from offset ${String(options.scanOffset)} due to max_scan_bytes.`;
    coverageAcc.recordOmission(msg);
    limitations.push(msg);
  }
  if (truncatedOps > 0) {
    const msg = `Retained ${String(acc.operations.length)} bitfield operation(s) up to max_operations; ${String(truncatedOps)} additional candidate operation(s) were omitted.`;
    coverageAcc.recordOmission(msg);
    limitations.push(msg);
  }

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
      end: options.scanOffset + options.scanBytes.length,
    },
    coverage: {
      status: coverageAcc.finalizeKnown(),
      examined_bytes: options.scanBytes.length,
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

  const repBytes = Buffer.byteLength(JSON.stringify(report), "utf8");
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
  const rawEvents = decodeHardwareBitfieldEvents({
    architecture: options.architecture,
    scanBytes: options.scanBytes,
    literalBytes: options.literalBytes,
    scanOffset: options.scanOffset,
    baseAddress: options.baseAddress,
    hasExplicitSvdAddress: (addr) =>
      options.svdCatalog !== null && options.svdCatalog.byAddress.has(addr),
  });
  yield "step";

  const acc: EventAccumulator = {
    operations: [],
    anomalies: [],
    seenAmbiguous: new Set(),
    touchedMap: new Map(),
    svdCatalog: options.svdCatalog,
    maxRepresentationBytes: options.maxRepresentationBytes,
    estimatedRepBytes: 512,
    rmwCount: 0,
    pollCount: 0,
  };
  let truncatedOps = 0;
  for (const ev of rawEvents) {
    if (acc.operations.length >= options.maxOperations) {
      truncatedOps += 1;
      continue;
    }
    const lim = recordDecodedOperation(acc, ev);
    if (lim !== null) return err(lim);
  }
  yield "step";

  return assembleBitfieldsReport(options, acc, truncatedOps);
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
