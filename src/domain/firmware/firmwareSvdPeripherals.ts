import type { Element } from "@xmldom/xmldom";
import { Budget } from "../budget.js";
import {
  decodeLimit,
  malformedInput,
  type ParseFailureError,
} from "../parseFailure.js";
import { err, ok, type Result } from "../result.js";
import {
  parseXmlDocumentWithinNodeLimit,
  xmlChildrenNamed,
  xmlFirstChildNamed,
} from "../xmlDocument.js";
import {
  DEFAULT_SVD_EXPANDED_CHARS,
  DEFAULT_SVD_XML_NODES,
} from "./firmwareMmioSynthesis.js";

export interface SvdRegisterDescriptor {
  readonly name: string;
  readonly sizeBits: number | null;
}

export interface SvdAddressBlockRange {
  readonly offset: bigint;
  readonly size: bigint;
}

export interface SvdPeripheralBlock {
  readonly name: string;
  readonly baseAddress: bigint;
  readonly addressBlocks: readonly SvdAddressBlockRange[];
  readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
}

export interface ParsedSvdPeripheralMap {
  readonly peripherals: readonly SvdPeripheralBlock[];
  readonly skipped: readonly string[];
}

export type SvdPeripheralParseError =
  | ParseFailureError<"malformed">
  | ParseFailureError<"unsupported">
  | ParseFailureError<"limit">;

interface IndexedSvdInterval {
  readonly start: bigint;
  readonly end: bigint;
  readonly prefixMaxEnd: bigint;
  readonly order: number;
  readonly peripheral: SvdPeripheralBlock;
}

const HEX_OR_DEC_UINT = /^(?:0x[0-9a-fA-F]+|[0-9]+)$/u;
const MAX_SKIPPED_DIAGNOSTICS = 32;
const DEFAULT_UNDECLARED_SPAN = 0x1000n;

const intervalIndexCache = new WeakMap<
  readonly SvdPeripheralBlock[],
  readonly IndexedSvdInterval[]
>();

const parseBigUint = (text: string | null): bigint | null => {
  if (text === null) return null;
  const trimmed = text.trim();
  if (!HEX_OR_DEC_UINT.test(trimmed)) return null;
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
};

const trimmedText = (element: Element | undefined): string | null => {
  if (element === undefined) return null;
  const text = (element.textContent ?? "").trim();
  return text.length > 0 ? `${text}` : null;
};

const buildSvdIntervalIndex = (
  peripherals: readonly SvdPeripheralBlock[],
): readonly IndexedSvdInterval[] => {
  const cached = intervalIndexCache.get(peripherals);
  if (cached !== undefined) return cached;

  const raw: {
    start: bigint;
    end: bigint;
    order: number;
    peripheral: SvdPeripheralBlock;
  }[] = [];
  for (let order = 0; order < peripherals.length; order += 1) {
    const peripheral = peripherals[order]!;
    for (const block of peripheral.addressBlocks) {
      if (block.size <= 0n) continue;
      const start = peripheral.baseAddress + block.offset;
      const end = start + block.size;
      raw.push({ start, end, order, peripheral });
    }
  }
  raw.sort((a, b) => {
    if (a.start !== b.start) return a.start < b.start ? -1 : 1;
    if (a.order !== b.order) return a.order - b.order;
    return a.end < b.end ? -1 : a.end > b.end ? 1 : 0;
  });

  const indexed: IndexedSvdInterval[] = [];
  let runningMaxEnd = 0n;
  for (const item of raw) {
    if (item.end > runningMaxEnd) runningMaxEnd = item.end;
    indexed.push({
      start: item.start,
      end: item.end,
      prefixMaxEnd: runningMaxEnd,
      order: item.order,
      peripheral: item.peripheral,
    });
  }
  intervalIndexCache.set(peripherals, indexed);
  return indexed;
};

/** Parse CMSIS-SVD `<peripheral>` base addresses, `<addressBlock>` intervals, and `<register>` offsets under bounded XML budgets. */
export const parseSvdPeripheralMap = (
  svdXml: string,
  options?: {
    readonly maxXmlNodes?: number;
    readonly maxExpandedChars?: number;
  },
): Result<ParsedSvdPeripheralMap, SvdPeripheralParseError> => {
  const maxXmlNodes = options?.maxXmlNodes ?? DEFAULT_SVD_XML_NODES;
  const maxExpandedChars =
    options?.maxExpandedChars ?? DEFAULT_SVD_EXPANDED_CHARS;

  const docResult = parseXmlDocumentWithinNodeLimit(svdXml, {
    maximumNodes: maxXmlNodes,
    lineEndings: "normalize",
  });
  if (!docResult.ok) {
    const failure = docResult.error;
    if ("kind" in failure && failure.kind === "node-limit") {
      return err(
        decodeLimit(
          "cmsis-svd",
          `svd_xml exceeded the ${String(failure.maximum)}-node XML ceiling`,
          { name: "max_svd_xml_nodes", maximum: failure.maximum },
        ),
      );
    }
    return err(failure);
  }

  const root = docResult.value.documentElement;
  if (root === null || root.localName !== "device") {
    return err(
      malformedInput("cmsis-svd", "CMSIS-SVD root element must be <device>."),
    );
  }

  const peripheralsEl = xmlFirstChildNamed(root, "peripherals");
  const skipped: string[] = [];
  if (peripheralsEl === undefined) {
    const empty: readonly SvdPeripheralBlock[] = [];
    buildSvdIntervalIndex(empty);
    return ok({ peripherals: empty, skipped });
  }

  const expandedBudget = new Budget(maxExpandedChars);
  const chargeExpandedChars = (
    chars: number,
  ): SvdPeripheralParseError | null => {
    const required = expandedBudget.used + chars;
    if (!expandedBudget.tryCharge(chars)) {
      return decodeLimit(
        "cmsis-svd",
        `CMSIS-SVD peripheral and register identifiers exceeded max_svd_expanded_chars (${String(maxExpandedChars)}).`,
        {
          name: "max_svd_expanded_chars",
          maximum: maxExpandedChars,
          required,
        },
      );
    }
    return null;
  };

  interface RawPeripheral {
    readonly name: string;
    readonly derivedFrom: string | null;
    readonly baseAddress: bigint;
    readonly ownAddressBlocks: readonly SvdAddressBlockRange[];
    readonly ownRegisters: ReadonlyMap<bigint, SvdRegisterDescriptor>;
    readonly ownMaxRegEnd: bigint;
  }

  const rawPeripherals: RawPeripheral[] = [];
  const byName = new Map<string, RawPeripheral>();

  for (const pEl of xmlChildrenNamed(peripheralsEl, "peripheral")) {
    const pName = trimmedText(xmlFirstChildNamed(pEl, "name"));
    const base = parseBigUint(
      trimmedText(xmlFirstChildNamed(pEl, "baseAddress")),
    );
    if (pName !== null) {
      const limitErr = chargeExpandedChars(pName.length);
      if (limitErr !== null) return err(limitErr);
    }
    if (pName === null || base === null) {
      if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
        skipped.push(
          `Skipped CMSIS-SVD <peripheral> (${pName ?? "unnamed"}) without a valid non-negative <baseAddress>.`,
        );
      }
      continue;
    }
    if (byName.has(pName)) {
      return err(
        malformedInput(
          "cmsis-svd",
          `Duplicate CMSIS-SVD <peripheral> name ${pName}.`,
        ),
      );
    }

    const ownAddressBlocks: SvdAddressBlockRange[] = [];
    for (const ab of xmlChildrenNamed(pEl, "addressBlock")) {
      const abOff =
        parseBigUint(trimmedText(xmlFirstChildNamed(ab, "offset"))) ?? 0n;
      const abSize = parseBigUint(trimmedText(xmlFirstChildNamed(ab, "size")));
      if (abSize !== null && abSize > 0n) {
        ownAddressBlocks.push({ offset: abOff, size: abSize });
      }
    }

    const ownRegisters = new Map<bigint, SvdRegisterDescriptor>();
    let ownMaxRegEnd = 4n;
    const regsEl = xmlFirstChildNamed(pEl, "registers");
    if (regsEl !== undefined) {
      for (const rEl of xmlChildrenNamed(regsEl, "register")) {
        const rName = trimmedText(xmlFirstChildNamed(rEl, "name"));
        const rOff = parseBigUint(
          trimmedText(xmlFirstChildNamed(rEl, "addressOffset")),
        );
        if (rName === null || rOff === null) {
          if (skipped.length < MAX_SKIPPED_DIAGNOSTICS) {
            skipped.push(
              `Skipped <register> (${rName ?? "unnamed"}) in ${pName} without a valid <addressOffset>.`,
            );
          }
          continue;
        }
        const limitErr = chargeExpandedChars(pName.length + rName.length + 1);
        if (limitErr !== null) return err(limitErr);
        const rSize = parseBigUint(
          trimmedText(xmlFirstChildNamed(rEl, "size")),
        );
        const sizeBits = rSize !== null && rSize <= 64n ? Number(rSize) : null;
        const byteWidth = BigInt(Math.max(1, (sizeBits ?? 32) >> 3));
        if (rOff + byteWidth > ownMaxRegEnd) ownMaxRegEnd = rOff + byteWidth;
        ownRegisters.set(rOff, { name: rName, sizeBits });
      }
    }

    const derivedAttr = pEl.getAttribute("derivedFrom");
    const entry: RawPeripheral = {
      name: pName,
      derivedFrom:
        derivedAttr !== null && derivedAttr.trim().length > 0
          ? derivedAttr.trim()
          : null,
      baseAddress: base,
      ownAddressBlocks,
      ownRegisters,
      ownMaxRegEnd,
    };
    rawPeripherals.push(entry);
    byName.set(pName, entry);
  }

  interface ResolvedLayout {
    readonly addressBlocks: readonly SvdAddressBlockRange[];
    readonly registers: ReadonlyMap<bigint, SvdRegisterDescriptor>;
    readonly maxRegEnd: bigint;
  }

  const resolvedByName = new Map<string, ResolvedLayout>();
  const visiting = new Set<string>();

  const resolvePeripheral = (
    raw: RawPeripheral,
  ): Result<ResolvedLayout, SvdPeripheralParseError> => {
    const existing = resolvedByName.get(raw.name);
    if (existing !== undefined) return ok(existing);
    if (visiting.has(raw.name)) {
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD derivedFrom inheritance cycle detected at <peripheral> ${raw.name}.`,
        ),
      );
    }
    visiting.add(raw.name);

    if (raw.derivedFrom === null) {
      visiting.delete(raw.name);
      const layout: ResolvedLayout = {
        addressBlocks: raw.ownAddressBlocks,
        registers: raw.ownRegisters,
        maxRegEnd: raw.ownMaxRegEnd,
      };
      resolvedByName.set(raw.name, layout);
      return ok(layout);
    }

    const parentRaw = byName.get(raw.derivedFrom);
    if (parentRaw === undefined) {
      visiting.delete(raw.name);
      return err(
        malformedInput(
          "cmsis-svd",
          `CMSIS-SVD <peripheral> ${raw.name} references missing derivedFrom peripheral ${raw.derivedFrom}.`,
        ),
      );
    }

    const parentRes = resolvePeripheral(parentRaw);
    visiting.delete(raw.name);
    if (!parentRes.ok) return parentRes;
    const parent = parentRes.value;

    const addressBlocks =
      raw.ownAddressBlocks.length > 0
        ? raw.ownAddressBlocks
        : parent.addressBlocks;

    // Share the parent's immutable register map directly when no local overrides exist.
    if (raw.ownRegisters.size === 0) {
      const sharedLayout: ResolvedLayout = {
        addressBlocks,
        registers: parent.registers,
        maxRegEnd: parent.maxRegEnd,
      };
      resolvedByName.set(raw.name, sharedLayout);
      return ok(sharedLayout);
    }

    if (parent.registers.size === 0) {
      const localOnlyLayout: ResolvedLayout = {
        addressBlocks,
        registers: raw.ownRegisters,
        maxRegEnd: raw.ownMaxRegEnd,
      };
      resolvedByName.set(raw.name, localOnlyLayout);
      return ok(localOnlyLayout);
    }

    // Charge inherited entries before allocating a merged override map.
    let inheritedChars = 0;
    for (const [off, reg] of parent.registers) {
      if (!raw.ownRegisters.has(off)) {
        inheritedChars += raw.name.length + reg.name.length + 1;
      }
    }
    if (inheritedChars > 0) {
      const limitErr = chargeExpandedChars(inheritedChars);
      if (limitErr !== null) return err(limitErr);
    }

    const merged = new Map<bigint, SvdRegisterDescriptor>(parent.registers);
    for (const [off, reg] of raw.ownRegisters) {
      merged.set(off, reg);
    }
    const maxRegEnd =
      raw.ownMaxRegEnd > parent.maxRegEnd ? raw.ownMaxRegEnd : parent.maxRegEnd;
    const mergedLayout: ResolvedLayout = {
      addressBlocks,
      registers: merged,
      maxRegEnd,
    };
    resolvedByName.set(raw.name, mergedLayout);
    return ok(mergedLayout);
  };

  const peripherals: SvdPeripheralBlock[] = [];
  for (const raw of rawPeripherals) {
    const resolved = resolvePeripheral(raw);
    if (!resolved.ok) return resolved;
    const { addressBlocks, registers, maxRegEnd } = resolved.value;
    const effectiveBlocks: readonly SvdAddressBlockRange[] =
      addressBlocks.length > 0
        ? addressBlocks
        : [
            {
              offset: 0n,
              size:
                maxRegEnd > DEFAULT_UNDECLARED_SPAN
                  ? maxRegEnd
                  : DEFAULT_UNDECLARED_SPAN,
            },
          ];
    peripherals.push({
      name: raw.name,
      baseAddress: raw.baseAddress,
      addressBlocks: effectiveBlocks,
      registers,
    });
  }

  peripherals.sort((a, b) =>
    a.baseAddress < b.baseAddress ? -1 : a.baseAddress > b.baseAddress ? 1 : 0,
  );
  buildSvdIntervalIndex(peripherals);
  return ok({ peripherals, skipped });
};

/** Resolve `address` to a CMSIS-SVD peripheral `<addressBlock>` and exact register offset using an augmented interval index. */
export const matchSvdAddress = (
  peripherals: readonly SvdPeripheralBlock[],
  address: bigint,
): {
  readonly peripheralName: string;
  readonly peripheralBase: bigint;
  readonly registerOffset: bigint;
  readonly registerName: string | null;
} | null => {
  if (peripherals.length === 0) return null;
  const intervals = buildSvdIntervalIndex(peripherals);
  if (intervals.length === 0) return null;

  // Binary search rightmost interval with start <= address.
  let lo = 0;
  let hi = intervals.length - 1;
  let candidateIdx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid]!.start <= address) {
      candidateIdx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidateIdx < 0) return null;

  let best: IndexedSvdInterval | null = null;
  for (let i = candidateIdx; i >= 0; i -= 1) {
    const cur = intervals[i]!;
    if (cur.prefixMaxEnd <= address) break;
    if (address < cur.end) {
      if (best === null || cur.order < best.order) {
        best = cur;
      }
    }
  }
  if (best === null) return null;

  const offset = address - best.peripheral.baseAddress;
  const exact = best.peripheral.registers.get(offset);
  return {
    peripheralName: best.peripheral.name,
    peripheralBase: best.peripheral.baseAddress,
    registerOffset: offset,
    registerName: exact?.name ?? null,
  };
};
