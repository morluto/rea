import { decodeLimit, type ParseFailureError } from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  FIRMWARE_REGISTER_BITFIELDS_FORMAT,
  formatBitfieldHex,
  type BitfieldAnomaly,
  type BitfieldArchitecture,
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

const sortStringsByCodePoint = (values: Iterable<string>): string[] =>
  [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

const bindingCandidates = (binding: SvdAddressBinding): readonly string[] =>
  binding.ambiguous
    ? binding.candidates
    : [`${binding.spec.peripheralName}.${binding.spec.registerName}`];

type CatalogEntry = NonNullable<
  ReturnType<ParsedSvdBitfieldCatalog["byAddress"]["get"]>
>;

const mergeHitCandidates = (
  hits: readonly { readonly entry: CatalogEntry }[],
): readonly string[] => {
  if (hits.length === 1 && hits[0]!.entry.ambiguous) {
    return hits[0]!.entry.candidates;
  }
  const candidateSet = new Set<string>();
  for (const h of hits) {
    if (h.entry.ambiguous) {
      for (const c of h.entry.candidates) candidateSet.add(c);
    } else {
      candidateSet.add(
        `${h.entry.spec.peripheralName}.${h.entry.spec.registerName}`,
      );
    }
  }
  return sortStringsByCodePoint(candidateSet);
};

export const lookupSvdAddressBinding = (
  catalog: ParsedSvdBitfieldCatalog,
  targetAddress: bigint,
  accessBytes: number,
): SvdAddressBinding | undefined => {
  const accessEnd = targetAddress + BigInt(accessBytes);
  const minCand = targetAddress >= 7n ? targetAddress - 7n : 0n;
  const maxCand = accessEnd - 1n;
  const hits: { readonly cand: bigint; readonly entry: CatalogEntry }[] = [];
  for (let cand = minCand; cand <= maxCand; cand += 1n) {
    const entry = catalog.byAddress.get(cand);
    if (entry === undefined) continue;
    const regBytes = entry.ambiguous ? entry.byteWidth : entry.spec.byteWidth;
    if (targetAddress < cand + BigInt(regBytes)) {
      hits.push({ cand, entry });
    }
  }
  if (hits.length === 0) return undefined;
  if (hits.length > 1 || hits[0]!.entry.ambiguous) {
    return {
      ambiguous: true,
      registerAddress: targetAddress,
      candidates: mergeHitCandidates(hits),
    };
  }
  const sole = hits[0]!;
  if (sole.entry.ambiguous) return undefined;
  const { spec } = sole.entry;
  if (
    sole.cand <= targetAddress &&
    accessEnd <= sole.cand + BigInt(spec.byteWidth)
  ) {
    return {
      ambiguous: false,
      spec,
      byteLaneOffset: Number(targetAddress - sole.cand),
    };
  }
  return undefined;
};

const mipsPhysicalAddress = (
  architecture: BitfieldArchitecture,
  virtualAddr: bigint,
): bigint | null =>
  architecture === "mips32le" &&
  virtualAddr >= 0x8000_0000n &&
  virtualAddr <= 0xbfff_ffffn
    ? virtualAddr & 0x1fff_ffffn
    : null;

const hasDirectSvdCoverage = (
  catalog: ParsedSvdBitfieldCatalog,
  addr: bigint,
): boolean => {
  const minCand = addr >= 7n ? addr - 7n : 0n;
  for (let cand = minCand; cand <= addr; cand += 1n) {
    const entry = catalog.byAddress.get(cand);
    if (entry === undefined) continue;
    const regBytes = entry.ambiguous ? entry.byteWidth : entry.spec.byteWidth;
    if (addr < cand + BigInt(regBytes)) return true;
  }
  return false;
};

export const hasArchitectureSvdCoverage = (
  catalog: ParsedSvdBitfieldCatalog,
  architecture: BitfieldArchitecture,
  targetAddress: bigint,
): boolean => {
  if (hasDirectSvdCoverage(catalog, targetAddress)) return true;
  const phys = mipsPhysicalAddress(architecture, targetAddress);
  return phys !== null && hasDirectSvdCoverage(catalog, phys);
};

const MAX_BINDING_CACHE_ENTRIES = 4_096;
const resolvedBindingCache = new WeakMap<
  ParsedSvdBitfieldCatalog,
  Map<string, SvdAddressBinding | null>
>();

const computeArchitectureSvdBinding = (
  catalog: ParsedSvdBitfieldCatalog,
  architecture: BitfieldArchitecture,
  targetAddress: bigint,
  accessBytes: number,
): SvdAddressBinding | undefined => {
  const direct = lookupSvdAddressBinding(catalog, targetAddress, accessBytes);
  const physAddr = mipsPhysicalAddress(architecture, targetAddress);
  if (physAddr === null || physAddr === targetAddress) return direct;
  const phys = lookupSvdAddressBinding(catalog, physAddr, accessBytes);
  if (direct === undefined) return phys;
  if (phys === undefined) return direct;
  if (
    !direct.ambiguous &&
    !phys.ambiguous &&
    direct.spec.peripheralName === phys.spec.peripheralName &&
    direct.spec.registerName === phys.spec.registerName &&
    direct.byteLaneOffset === phys.byteLaneOffset
  ) {
    return direct;
  }
  const merged = new Set([
    ...bindingCandidates(direct),
    ...bindingCandidates(phys),
  ]);
  return {
    ambiguous: true,
    registerAddress: targetAddress,
    candidates: sortStringsByCodePoint(merged),
  };
};

export const resolveArchitectureSvdBinding = (
  catalog: ParsedSvdBitfieldCatalog,
  architecture: BitfieldArchitecture,
  targetAddress: bigint,
  accessBytes: number,
): SvdAddressBinding | undefined => {
  let cache = resolvedBindingCache.get(catalog);
  if (cache === undefined) {
    cache = new Map();
    resolvedBindingCache.set(catalog, cache);
  }
  const key = `${architecture}:${String(accessBytes)}:${String(targetAddress)}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached ?? undefined;
  const computed = computeArchitectureSvdBinding(
    catalog,
    architecture,
    targetAddress,
    accessBytes,
  );
  if (cache.size >= MAX_BINDING_CACHE_ENTRIES) cache.clear();
  cache.set(key, computed ?? null);
  return computed;
};

export const escapedUtf8Bytes = (text: string): number =>
  Buffer.byteLength(JSON.stringify(text), "utf8");

export interface EventAccumulator {
  readonly architecture: BitfieldArchitecture;
  readonly operations: RegisterBitfieldOperation[];
  readonly anomalies: BitfieldAnomaly[];
  readonly seenAmbiguous: Set<bigint>;
  readonly touchedMap: Map<
    bigint,
    {
      readonly displayAddress: bigint;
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
        ? (f.enums.write.get(masks.fSet) ?? null)
        : null,
    });
    if (lim !== null) return lim;
  }
  if (masks.fClr !== 0n) {
    const enumForZero =
      masks.fSet === 0n && determinesFullField
        ? (f.enums.write.get(0n) ?? null)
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

const emitSingleDirectWriteField = (
  ctx: ProjectionContext,
  effects: DecodedFieldEffect[],
  f: SvdBitfieldSpec,
  state: { readonly shiftedVal: bigint; readonly allLaneRo: boolean },
): ParseFailureError<"limit"> | null => {
  const fMask = maskRange64(f.lsb, f.msb);
  const overlap = fMask & ctx.laneMask;
  const fieldVal = (state.shiftedVal & overlap) >> BigInt(f.lsb);
  if (f.access === "read-only" && (fieldVal !== 0n || state.allLaneRo)) {
    const lim = appendAnomalyCharged(ctx.acc, {
      code: "write_to_read_only_bitfield",
      severity: "error",
      instruction_address: ctx.insnHex,
      target_address: ctx.targetHex,
      detail: `Direct write at ${ctx.insnHex} writes ${formatBitfieldHex(fieldVal)} into read-only bitfield ${ctx.spec.peripheralName}.${ctx.spec.registerName}.${f.name}.`,
    });
    if (lim !== null) return lim;
  }
  if (overlap === fMask) {
    return appendFieldEffectCharged(ctx.acc, effects, {
      field_name: f.name,
      bit_range: `[${String(f.msb)}:${String(f.lsb)}]`,
      action: "write_value",
      numeric_value: formatBitfieldHex(fieldVal),
      enumerated_name: f.enums.write.get(fieldVal) ?? null,
    });
  }
  const fullMask = (1n << BigInt(f.msb - f.lsb + 1)) - 1n;
  const fClr = (~state.shiftedVal & overlap) >> BigInt(f.lsb);
  return emitRmwFieldEffects(ctx.acc, effects, f, {
    fSet: fieldVal,
    fClr,
    fullMask,
  });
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
    if ((maskRange64(f.lsb, f.msb) & ctx.laneMask) === 0n) continue;
    touchedNames.push(f.name);
    const effLim = emitSingleDirectWriteField(ctx, effects, f, {
      shiftedVal,
      allLaneRo,
    });
    if (effLim !== null) return err(effLim);
  }
  return ok({ effects, touchedNames });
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
      enumerated_name:
        hit === fullMask ? (f.enums.read.get(hit) ?? null) : null,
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
