import {
  decodeCompactUnwindEncoding,
  type CompactUnwindArchitecture,
  type CompactUnwindEncoding,
} from "../../domain/apple/compactUnwindEncoding.js";
import { hexLiteral as hex } from "../../domain/hexLiteral.js";
import type {
  InspectMachoUnwindRangesInput,
  MachoUnwindFunction,
} from "../../domain/native/machoUnwindRanges.js";
import { lookupInterval, type IntervalIndex } from "./MachoAddressIndex.js";

type FunctionIssue = MachoUnwindFunction["issues"][number];

export interface UnwindFunctionContext {
  readonly architecture: CompactUnwindArchitecture;
  readonly imageBase: bigint | null;
  readonly executable: IntervalIndex<boolean>;
  readonly personalityOffsets: readonly number[];
  readonly ehFrameBytes: bigint;
}

export interface UnwindFunctionPlacement {
  readonly index: number;
  readonly pageIndex: number;
  readonly functionOffset: number;
  readonly encoding: number | null;
  readonly previousOffset: number;
  readonly endOffset: number;
  readonly pageStart: number;
  readonly pageEnd: number;
  readonly lsdaOffset: number | undefined;
}

export interface ClassifiedUnwindFunction {
  readonly decoded: CompactUnwindEncoding | null;
  readonly issues: readonly FunctionIssue[];
}

const NO_ISSUES: readonly FunctionIssue[] = Object.freeze([]);

const imageAddress = (
  { imageBase }: UnwindFunctionContext,
  offset: number,
): bigint | null => (imageBase === null ? null : imageBase + BigInt(offset));

const rangeIssues = (
  context: UnwindFunctionContext,
  at: UnwindFunctionPlacement,
): readonly FunctionIssue[] => {
  const { functionOffset, endOffset, pageStart, pageEnd } = at;
  const address = imageAddress(context, functionOffset);
  const unsorted = functionOffset < at.previousOffset;
  const outsidePage =
    functionOffset < pageStart ||
    (pageEnd > pageStart && functionOffset >= pageEnd);
  const outOfText =
    address !== null && lookupInterval(context.executable, address) !== true;
  if (!unsorted && !outsidePage && !outOfText && endOffset > functionOffset)
    return NO_ISSUES;
  return [
    ...(unsorted ? (["unsorted"] as const) : []),
    ...(endOffset === functionOffset ? (["empty_range"] as const) : []),
    ...(endOffset < functionOffset ? (["end_before_start"] as const) : []),
    ...(outsidePage ? (["outside_page"] as const) : []),
    ...(outOfText ? (["out_of_text"] as const) : []),
  ];
};

const encodingIssues = (
  context: UnwindFunctionContext,
  decoded: CompactUnwindEncoding | null,
  lsdaOffset: number | undefined,
): readonly FunctionIssue[] => {
  if (decoded === null) return ["encoding_unresolved"];
  const { mode, personalityIndex, hasLsda, dwarfFdeOffset } = decoded;
  const modeUnknown = mode === "unknown";
  const personalityUnresolved =
    personalityIndex !== null &&
    personalityIndex > context.personalityOffsets.length;
  const lsdaDisagrees =
    mode === "dwarf"
      ? hasLsda && lsdaOffset === undefined
      : hasLsda !== (lsdaOffset !== undefined);
  const fdeOutside =
    dwarfFdeOffset !== null && dwarfFdeOffset >= context.ehFrameBytes;
  if (!modeUnknown && !personalityUnresolved && !lsdaDisagrees && !fdeOutside)
    return NO_ISSUES;
  return [
    ...(modeUnknown ? (["mode_unknown"] as const) : []),
    ...(personalityUnresolved ? (["personality_unresolved"] as const) : []),
    ...(lsdaDisagrees
      ? [hasLsda ? ("lsda_missing" as const) : ("lsda_unflagged" as const)]
      : []),
    ...(fdeOutside ? (["fde_outside_eh_frame"] as const) : []),
  ];
};

export const classifyUnwindFunction = (
  context: UnwindFunctionContext,
  at: UnwindFunctionPlacement,
): ClassifiedUnwindFunction => {
  const decoded =
    at.encoding === null
      ? null
      : decodeCompactUnwindEncoding(at.encoding, context.architecture);
  const range = rangeIssues(context, at);
  const encoding = encodingIssues(context, decoded, at.lsdaOffset);
  return {
    decoded,
    issues:
      range.length + encoding.length === 0
        ? NO_ISSUES
        : [...range, ...encoding],
  };
};

export const describeUnwindFunction = (
  context: UnwindFunctionContext,
  at: UnwindFunctionPlacement,
  { decoded, issues }: ClassifiedUnwindFunction,
): MachoUnwindFunction => {
  const { functionOffset, encoding, lsdaOffset } = at;
  const address = imageAddress(context, functionOffset);
  const length = at.endOffset - functionOffset;
  const personalityIndex = decoded?.personalityIndex ?? null;
  const pointerOffset =
    personalityIndex === null
      ? undefined
      : context.personalityOffsets[personalityIndex - 1];
  const dwarfOffset = decoded?.dwarfFdeOffset ?? null;
  return {
    index: at.index,
    page_index: at.pageIndex,
    function_offset: hex(functionOffset),
    address: address === null ? null : hex(address),
    derived_length: length < 0 ? null : length,
    encoding: encoding === null ? null : hex(encoding),
    mode: decoded?.mode ?? null,
    function_start: decoded?.functionStart ?? null,
    personality:
      personalityIndex === null
        ? null
        : {
            index: personalityIndex,
            pointer_offset:
              pointerOffset === undefined ? null : hex(pointerOffset),
          },
    has_lsda: decoded?.hasLsda ?? null,
    lsda_offset: lsdaOffset === undefined ? null : hex(lsdaOffset),
    dwarf_fde_offset: dwarfOffset === null ? null : hex(dwarfOffset),
    issues: [...issues],
  };
};

export const selectsUnwindFunction = (
  kind: InspectMachoUnwindRangesInput["kind"],
  { decoded, issues }: ClassifiedUnwindFunction,
  lsdaOffset: number | undefined,
): boolean => {
  switch (kind) {
    case "functions":
      return true;
    case "dwarf":
      return decoded?.mode === "dwarf";
    case "lsda":
      return decoded?.hasLsda === true || lsdaOffset !== undefined;
    case "issues":
      return issues.length > 0;
    case "pages":
      return false;
  }
};
