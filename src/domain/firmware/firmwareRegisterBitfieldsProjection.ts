import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_REGISTER_BITFIELDS_FORMAT,
  formatBitfieldHex,
  type BitfieldAnomaly,
  type DecodedFieldEffect,
  type RegisterBitfieldOperation,
} from "./firmwareRegisterBitfields.js";
import {
  accessMaskForWidth,
  type RawDecodedBitfieldEvent,
} from "./firmwareRegisterBitfieldsMicroIr.js";
import type {
  ParsedSvdBitfieldCatalog,
  SvdAddressBinding,
  SvdBitfieldSpec,
  SvdRegisterBitfieldSpec,
} from "./firmwareSvdBitfields.js";
import { maskRange64 } from "./firmwareSvdValueParsers.js";

export const lookupSvdAddressBinding = (
  catalog: ParsedSvdBitfieldCatalog,
  targetAddress: bigint,
  accessBytes: number,
): SvdAddressBinding | undefined => {
  for (let back = 0; back < 8; back += 1) {
    if (targetAddress < BigInt(back)) break;
    const cand = targetAddress - BigInt(back);
    const entry = catalog.byAddress.get(cand);
    if (entry === undefined) continue;
    const regBytes = entry.ambiguous ? entry.byteWidth : entry.spec.byteWidth;
    if (back + accessBytes <= regBytes) {
      return entry.ambiguous
        ? {
            ambiguous: true,
            registerAddress: cand,
            candidates: entry.candidates,
          }
        : { ambiguous: false, spec: entry.spec, byteLaneOffset: back };
    }
  }
  return undefined;
};

export const escapedUtf8Bytes = (text: string): number =>
  Buffer.byteLength(JSON.stringify(text), "utf8");

export interface EventAccumulator {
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

export const chargeRepBytes = (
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

export const appendAnomalyCharged = (
  acc: EventAccumulator,
  anomaly: BitfieldAnomaly,
): ParseFailureError<"limit"> | null => {
  const cost =
    escapedUtf8Bytes(anomaly.detail) +
    escapedUtf8Bytes(anomaly.target_address) +
    (anomaly.instruction_address === null
      ? 4
      : escapedUtf8Bytes(anomaly.instruction_address)) +
    96;
  const lim = chargeRepBytes(acc, cost);
  if (lim !== null) return lim;
  acc.anomalies.push(anomaly);
  return null;
};

const appendFieldEffectCharged = (
  acc: EventAccumulator,
  effects: DecodedFieldEffect[],
  effect: DecodedFieldEffect,
): ParseFailureError<"limit"> | null => {
  const cost =
    escapedUtf8Bytes(effect.field_name) +
    escapedUtf8Bytes(effect.bit_range) +
    escapedUtf8Bytes(effect.numeric_value) +
    (effect.enumerated_name === null
      ? 4
      : escapedUtf8Bytes(effect.enumerated_name)) +
    88;
  const lim = chargeRepBytes(acc, cost);
  if (lim !== null) return lim;
  effects.push(effect);
  return null;
};

interface ProjectionContext {
  readonly acc: EventAccumulator;
  readonly spec: SvdRegisterBitfieldSpec;
  readonly shiftBits: bigint;
  readonly laneMask: bigint;
  readonly insnHex: string;
  readonly targetHex: string;
}

const isWhollyReadOnlyLane = (
  fields: readonly SvdBitfieldSpec[],
  laneMask: bigint,
): boolean => {
  let seen = false;
  for (const f of fields) {
    if ((maskRange64(f.lsb, f.msb) & laneMask) === 0n) continue;
    seen = true;
    if (f.access !== "read-only") return false;
  }
  return seen;
};

const projectDirectWriteEffects = (
  ctx: ProjectionContext,
  writtenValue: bigint,
): Result<
  { readonly effects: DecodedFieldEffect[]; readonly touchedNames: string[] },
  ParseFailureError<"limit">
> => {
  const effects: DecodedFieldEffect[] = [];
  const touchedNames: string[] = [];
  const shiftedVal = (writtenValue << ctx.shiftBits) & ctx.laneMask;
  const stray = shiftedVal & ~ctx.spec.definedMask & ctx.laneMask;
  if (ctx.spec.fields.length > 0 && stray !== 0n) {
    const lim = appendAnomalyCharged(ctx.acc, {
      code: "reserved_bits_modified",
      severity: "warning",
      instruction_address: ctx.insnHex,
      target_address: ctx.targetHex,
      detail: `Write ${formatBitfieldHex(writtenValue)} to ${ctx.spec.peripheralName}.${ctx.spec.registerName} sets undeclared/reserved bitmask ${formatBitfieldHex(stray)}.`,
    });
    if (lim !== null) return err(lim);
  }
  const allLaneRo =
    ctx.spec.registerAccess === "read-only" ||
    isWhollyReadOnlyLane(ctx.spec.fields, ctx.laneMask);
  for (const f of ctx.spec.fields) {
    const fMask = maskRange64(f.lsb, f.msb);
    const overlap = fMask & ctx.laneMask;
    if (overlap === 0n) continue;
    touchedNames.push(f.name);
    const fullFieldCovered = overlap === fMask;
    const fieldVal = (shiftedVal & overlap) >> BigInt(f.lsb);
    if (f.access === "read-only" && (fieldVal !== 0n || allLaneRo)) {
      const lim = appendAnomalyCharged(ctx.acc, {
        code: "write_to_read_only_bitfield",
        severity: "error",
        instruction_address: ctx.insnHex,
        target_address: ctx.targetHex,
        detail: `Direct write at ${ctx.insnHex} writes ${formatBitfieldHex(fieldVal)} into read-only bitfield ${ctx.spec.peripheralName}.${ctx.spec.registerName}.${f.name}.`,
      });
      if (lim !== null) return err(lim);
    }
    const effLim = appendFieldEffectCharged(ctx.acc, effects, {
      field_name: f.name,
      bit_range: `[${String(f.msb)}:${String(f.lsb)}]`,
      action: "write_value",
      numeric_value: formatBitfieldHex(fieldVal),
      enumerated_name: fullFieldCovered
        ? (f.enums.get(fieldVal) ?? null)
        : null,
    });
    if (effLim !== null) return err(effLim);
  }
  return ok({ effects, touchedNames });
};

const emitRmwFieldEffects = (
  acc: EventAccumulator,
  effects: DecodedFieldEffect[],
  f: SvdBitfieldSpec,
  masks: {
    readonly fSet: bigint;
    readonly fClr: bigint;
    readonly fullMask: bigint;
  },
): ParseFailureError<"limit"> | null => {
  const bitRange = `[${String(f.msb)}:${String(f.lsb)}]`;
  const determinesFullField = (masks.fSet | masks.fClr) === masks.fullMask;
  if (masks.fSet !== 0n) {
    const lim = appendFieldEffectCharged(acc, effects, {
      field_name: f.name,
      bit_range: bitRange,
      action: "set_bits",
      numeric_value: formatBitfieldHex(masks.fSet),
      enumerated_name: determinesFullField
        ? (f.enums.get(masks.fSet) ?? null)
        : null,
    });
    if (lim !== null) return lim;
  }
  if (masks.fClr !== 0n) {
    const enumForZero =
      masks.fSet === 0n && determinesFullField
        ? (f.enums.get(0n) ?? null)
        : null;
    const lim = appendFieldEffectCharged(acc, effects, {
      field_name: f.name,
      bit_range: bitRange,
      action: "clear_bits",
      numeric_value: formatBitfieldHex(masks.fClr),
      enumerated_name: enumForZero,
    });
    if (lim !== null) return lim;
  }
  return null;
};

const projectRmwEffects = (
  ctx: ProjectionContext,
  setMask: bigint,
  clearedMask: bigint,
): Result<
  { readonly effects: DecodedFieldEffect[]; readonly touchedNames: string[] },
  ParseFailureError<"limit">
> => {
  const effects: DecodedFieldEffect[] = [];
  const touchedNames: string[] = [];
  const shiftedSet = (setMask << ctx.shiftBits) & ctx.laneMask;
  const shiftedClr = (clearedMask << ctx.shiftBits) & ctx.laneMask;
  const stray =
    (shiftedSet | shiftedClr) & ~ctx.spec.definedMask & ctx.laneMask;
  if (ctx.spec.fields.length > 0 && stray !== 0n) {
    const lim = appendAnomalyCharged(ctx.acc, {
      code: "reserved_bits_modified",
      severity: "warning",
      instruction_address: ctx.insnHex,
      target_address: ctx.targetHex,
      detail: `Read-modify-write on ${ctx.spec.peripheralName}.${ctx.spec.registerName} alters undeclared/reserved bitmask ${formatBitfieldHex(stray)}.`,
    });
    if (lim !== null) return err(lim);
  }
  for (const f of ctx.spec.fields) {
    const m = maskRange64(f.lsb, f.msb);
    const fSet = (shiftedSet & m) >> BigInt(f.lsb);
    const fClr = (shiftedClr & m) >> BigInt(f.lsb);
    if (fSet === 0n && fClr === 0n) continue;
    touchedNames.push(f.name);
    if (f.access === "read-only") {
      const lim = appendAnomalyCharged(ctx.acc, {
        code: "write_to_read_only_bitfield",
        severity: "error",
        instruction_address: ctx.insnHex,
        target_address: ctx.targetHex,
        detail: `Read-modify-write at ${ctx.insnHex} modifies read-only bitfield ${ctx.spec.peripheralName}.${ctx.spec.registerName}.${f.name}.`,
      });
      if (lim !== null) return err(lim);
    }
    const fullMask = (1n << BigInt(f.msb - f.lsb + 1)) - 1n;
    const effLim = emitRmwFieldEffects(ctx.acc, effects, f, {
      fSet,
      fClr,
      fullMask,
    });
    if (effLim !== null) return err(effLim);
  }
  return ok({ effects, touchedNames });
};

const projectPollEffects = (
  ctx: ProjectionContext,
  polledMask: bigint,
): Result<
  { readonly effects: DecodedFieldEffect[]; readonly touchedNames: string[] },
  ParseFailureError<"limit">
> => {
  const effects: DecodedFieldEffect[] = [];
  const touchedNames: string[] = [];
  const shiftedPoll = (polledMask << ctx.shiftBits) & ctx.laneMask;
  for (const f of ctx.spec.fields) {
    const m = maskRange64(f.lsb, f.msb);
    const hit = (shiftedPoll & m) >> BigInt(f.lsb);
    if (hit === 0n) continue;
    touchedNames.push(f.name);
    const fullMask = (1n << BigInt(f.msb - f.lsb + 1)) - 1n;
    const effLim = appendFieldEffectCharged(ctx.acc, effects, {
      field_name: f.name,
      bit_range: `[${String(f.msb)}:${String(f.lsb)}]`,
      action: "poll_mask",
      numeric_value: formatBitfieldHex(hit),
      enumerated_name: hit === fullMask ? (f.enums.get(hit) ?? null) : null,
    });
    if (effLim !== null) return err(effLim);
  }
  return ok({ effects, touchedNames });
};

export const projectFieldEffects = (
  acc: EventAccumulator,
  binding: {
    readonly spec: SvdRegisterBitfieldSpec;
    readonly byteLaneOffset: number;
  },
  ev: RawDecodedBitfieldEvent,
  coords: { readonly insnHex: string; readonly targetHex: string },
): Result<
  { readonly effects: DecodedFieldEffect[]; readonly touchedNames: string[] },
  ParseFailureError<"limit">
> => {
  const shiftBits = BigInt(binding.byteLaneOffset * 8);
  const laneMask = accessMaskForWidth(ev.accessBytes) << shiftBits;
  const ctx: ProjectionContext = {
    acc,
    spec: binding.spec,
    shiftBits,
    laneMask,
    insnHex: coords.insnHex,
    targetHex: coords.targetHex,
  };
  if (ev.kind === "direct_constant_write" && ev.writtenValue !== null) {
    return projectDirectWriteEffects(ctx, ev.writtenValue);
  }
  if (ev.kind === "read_modify_write") {
    return projectRmwEffects(ctx, ev.setMask ?? 0n, ev.clearedMask ?? 0n);
  }
  if (ev.kind === "status_poll_loop" && ev.polledMask !== null) {
    return projectPollEffects(ctx, ev.polledMask);
  }
  return ok({ effects: [], touchedNames: [] });
};
