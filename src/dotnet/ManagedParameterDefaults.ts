import type {
  ManagedMemberInspection,
  ManagedParseIssue,
} from "../domain/managed/managedArtifact.js";
import type { ManagedConstantReader } from "./ManagedConstants.js";
import { managedDecodeBudget } from "../domain/managed/managedDecodeBudget.js";
import {
  metadataRowOffset,
  type ManagedMetadataLayout,
} from "../domain/managed/managedMetadataLayout.js";
import {
  managedMetadataReader,
  metadataRowCursor,
  metadataToken,
  readMetadataString,
} from "../domain/managed/managedMetadataHeaps.js";
import {
  memberListDefinitionRow,
  memberListListsDefinition,
  memberListTable,
  validatedMemberListStart,
} from "../domain/managed/managedMemberPointers.js";
import { readMethodParamList } from "./ManagedMethodDefinitionRows.js";
import {
  managedFailure,
  ManagedReaderFailure,
  readManagedValue,
} from "../domain/managed/managedReaderFailure.js";

type ParameterDefault = NonNullable<
  ManagedMemberInspection["methods"][number]["parameter_defaults"]
>[number];

interface ParamRuns {
  readonly starts: Uint32Array;
  readonly earlierEnd: Uint32Array;
  readonly laterStart: Uint32Array;
  readonly sentinel: number;
}

const readParamRuns = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
): ParamRuns => {
  const methods = layout.table(6)?.rowCount ?? 0;
  const list = memberListTable(layout, 8);
  const sentinel = (list?.rowCount ?? 0) + 1;
  managedDecodeBudget(layout).reserve(
    3 * (methods + 2) * Uint32Array.BYTES_PER_ELEMENT + 256,
    layout.table(6)?.offset ?? null,
  );
  const starts = new Uint32Array(methods + 2);
  for (let row = 1; row <= methods; row += 1)
    starts[row] =
      validatedMemberListStart(
        readMethodParamList(bytes, layout, row).raw,
        list,
      ) ?? 0;
  starts[methods + 1] = sentinel;
  const occupied = (row: number): boolean => {
    const start = starts[row] ?? 0;
    const end = starts[row + 1] ?? 0;
    return start !== 0 && end !== 0 && start < end;
  };
  const earlierEnd = new Uint32Array(methods + 2);
  for (let row = 2; row <= methods; row += 1)
    earlierEnd[row] = Math.max(
      earlierEnd[row - 1] ?? 0,
      occupied(row - 1) ? (starts[row] ?? 0) : 0,
    );
  const laterStart = new Uint32Array(methods + 2).fill(sentinel);
  for (let row = methods - 1; row >= 1; row -= 1)
    laterStart[row] = Math.min(
      laterStart[row + 1] ?? sentinel,
      occupied(row + 1) ? (starts[row + 1] ?? sentinel) : sentinel,
    );
  return { starts, earlierEnd, laterStart, sentinel };
};

const attributedRun = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  runs: ParamRuns,
  row: number,
): { readonly start: number; readonly end: number } => {
  const own = readMethodParamList(bytes, layout, row);
  const start = runs.starts[row] ?? 0;
  const end = runs.starts[row + 1] ?? 0;
  const unknown = (detail: string, offset = own.offset) =>
    managedFailure(
      "invalid-row",
      `metadata.MethodDef:${metadataToken(6, row)}`,
      `${detail}; its parameter defaults are unknown`,
      offset,
    );
  const range = `the one-based list range 1..${String(runs.sentinel)}`;
  if (start === 0)
    throw unknown(
      `MethodDef ParamList start ${String(own.raw)} is outside ${range}`,
    );
  if (end === 0) {
    const next = readMethodParamList(bytes, layout, row + 1);
    throw unknown(
      `Next MethodDef ParamList start ${String(next.raw)}, which ends this run, is outside ${range}`,
      next.offset,
    );
  }
  if (end < start)
    throw unknown(
      `MethodDef ParamList run ${String(start)}..${String(end)} ends before it starts`,
    );
  if (
    start < end &&
    ((runs.earlierEnd[row] ?? 0) > start ||
      (runs.laterStart[row] ?? runs.sentinel) < end)
  )
    throw unknown(
      `MethodDef ParamList run ${String(start)}..${String(end)} is out of order with another method's nonempty run`,
    );
  return { start, end };
};

const readParamFlags = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  row: number,
): { readonly offset: number; readonly flags: number } => {
  const offset = metadataRowOffset(layout, 8, row);
  return { offset, flags: managedMetadataReader(bytes).u16(offset) };
};

const unownedParameterDefault = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  constant: ManagedConstantReader,
  runs: ParamRuns,
): ManagedReaderFailure | null => {
  const declares = (row: number, reason: string) => {
    const { offset, flags } = readParamFlags(bytes, layout, row);
    return !constant.declares(8, row, flags)
      ? null
      : managedFailure(
          "invalid-row",
          `metadata.Param:${metadataToken(8, row)}`,
          `Param row declares a default, but ${reason}, so its method is unknown; parameter defaults are unknown`,
          offset,
        );
  };
  const rows = layout.table(8)?.rowCount ?? 0;
  for (let row = 1; row <= rows; row += 1) {
    if (memberListListsDefinition(bytes, layout, 8, row)) continue;
    const failure = declares(row, "no ParamPtr row lists it");
    if (failure !== null) return failure;
  }
  let first = runs.sentinel;
  for (let row = 1; row < runs.starts.length - 1; row += 1) {
    const start = runs.starts[row] ?? 0;
    if (start !== 0 && start < first) first = start;
  }
  for (let position = 1; position < first; position += 1) {
    const failure = declares(
      memberListDefinitionRow(bytes, layout, 8, position),
      "its list position precedes every MethodDef ParamList run",
    );
    if (failure !== null) return failure;
  }
  return null;
};

export const createManagedParameterDefaultReader = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  issues: ManagedParseIssue[],
  constant: ManagedConstantReader,
): ((methodRow: number) => ParameterDefault[] | null) => {
  let runs: ParamRuns | undefined;
  let unowned: ManagedReaderFailure | null | undefined;
  return (methodRow) => {
    if ((layout.table(8)?.rowCount ?? 0) === 0) return [];
    try {
      runs ??= readParamRuns(bytes, layout);
      const { start, end } = attributedRun(bytes, layout, runs, methodRow);
      if (unowned === undefined)
        unowned = unownedParameterDefault(bytes, layout, constant, runs);
      if (unowned !== null) throw unowned;
      const defaults: ParameterDefault[] = [];
      for (let position = start; position < end; position += 1) {
        const row = memberListDefinitionRow(bytes, layout, 8, position);
        const entry = readManagedValue((): ParameterDefault | null => {
          const declared = constant(
            8,
            row,
            readParamFlags(bytes, layout, row).flags,
          );
          if (declared === null) return null;
          const cursor = metadataRowCursor(bytes, layout, 8, row);
          const flags = cursor.u16();
          const sequence = cursor.u16();
          const nameIndex = cursor.readIndex(layout.stringIndexSize);
          return {
            token: metadataToken(8, row),
            row_offset: cursor.start,
            sequence,
            name: readMetadataString(bytes, layout, nameIndex),
            flags,
            constant: declared,
          };
        }, issues);
        if (entry !== undefined && entry !== null) defaults.push(entry);
      }
      return defaults;
    } catch (cause: unknown) {
      if (
        !(cause instanceof ManagedReaderFailure) ||
        cause.issue.code === "resource-limit"
      )
        throw cause;
      issues.push(cause.issue);
      return null;
    }
  };
};
