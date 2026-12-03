import type { ManagedParseIssue } from "./managedArtifact.js";
import { managedDecodeBudget } from "./managedDecodeBudget.js";
import type { ManagedMetadataLayout } from "./managedMetadataLayout.js";
import { metadataToken } from "./managedMetadataHeaps.js";
import {
  memberListTable,
  validatedMemberListStart,
} from "./managedMemberPointers.js";

import {
  readTypeDefinitionRowFacts,
  type TypeDefinitionRowFacts,
} from "./managedTypeDefinitionRows.js";

export type MemberDefinitionTable = 4 | 6;

export interface TypeMemberListRange {
  readonly start: number | null;
  /** Next TypeDef's validated start, or the one-past-end sentinel. */
  readonly end: number | null;
}

export interface TypeMemberListEntry {
  readonly source: TypeDefinitionRowFacts;
  readonly field: TypeMemberListRange;
  readonly method: TypeMemberListRange;
}

/** Parsed TypeDef list coordinates for one metadata-layout lifetime. */
export interface TypeMemberListFacts {
  readonly entries: readonly TypeMemberListEntry[];
  readonly issues: readonly ManagedParseIssue[];
}

const memberListCoordinates = [
  ["field", "FieldList", "fieldListRaw", "fieldListOffset"],
  ["method", "MethodList", "methodListRaw", "methodListOffset"],
] as const;

export const readTypeMemberListFacts = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
): TypeMemberListFacts => {
  const tables = {
    field: memberListTable(layout, 4),
    method: memberListTable(layout, 6),
  };
  const rows: {
    source: TypeDefinitionRowFacts;
    field: number | null;
    method: number | null;
  }[] = [];
  const issues: ManagedParseIssue[] = [];
  const types = layout.table(2);
  const typeCount = types?.rowCount ?? 0;
  // Peak retained shape includes shared scalar source facts, the parsed-start
  // and range arrays, plus each eventual JSON object/key projection. Malformed
  // row diagnostics are admitted separately before they are allocated.
  managedDecodeBudget(layout).reserve(
    typeCount * 640 + 256,
    types?.offset ?? null,
  );
  for (let row = 1; row <= typeCount; row += 1) {
    const source = readTypeDefinitionRowFacts(bytes, layout, row);
    const entry = {
      source,
      field: validatedMemberListStart(source.fieldListRaw, tables.field),
      method: validatedMemberListStart(source.methodListRaw, tables.method),
    };
    rows.push(entry);
    for (const [member, name, rawKey, offsetKey] of memberListCoordinates) {
      if (entry[member] !== null) continue;
      const offset = source[offsetKey];
      managedDecodeBudget(layout).reserve(512, offset);
      issues.push({
        code: "invalid-row",
        scope: `metadata.TypeDef:${metadataToken(2, row)}`,
        offset,
        detail: `TypeDef ${name} start ${String(source[rawKey])} is outside the one-based list range 1..${String((tables[member]?.rowCount ?? 0) + 1)}`,
      });
    }
  }
  const nonmonotonic = { field: new Set<number>(), method: new Set<number>() };
  const previousKnown = { field: -1, method: -1 };
  for (const [index, entry] of rows.entries()) {
    for (const [member, name, , offsetKey] of memberListCoordinates) {
      const after = entry[member];
      // An invalid coordinate cannot establish a range endpoint, but it
      // cannot hide a decrease between the surrounding valid coordinates.
      if (after === null) continue;
      const preceding = previousKnown[member];
      const before = rows[preceding]?.[member] ?? null;
      previousKnown[member] = index;
      if (before === null || after >= before) continue;
      const offset = entry.source[offsetKey];
      managedDecodeBudget(layout).reserve(512, offset);
      const affected = nonmonotonic[member];
      affected.add(preceding);
      affected.add(index);
      issues.push({
        code: "invalid-row",
        scope: `metadata.TypeDef:${metadataToken(2, index + 1)}`,
        offset,
        detail: `TypeDef ${name} start ${String(after)} decreases from preceding start ${String(before)}; affected member ranges are unknown`,
      });
    }
  }
  const range = (
    member: keyof typeof tables,
    index: number,
  ): TypeMemberListRange => {
    const next = rows[index + 1];
    const affected = nonmonotonic[member];
    const invalidated = affected.has(index);
    return {
      start: invalidated ? null : rows[index]![member],
      end:
        next === undefined
          ? (tables[member]?.rowCount ?? 0) + 1
          : invalidated || affected.has(index + 1)
            ? null
            : next[member],
    };
  };
  const entries = rows.map(({ source }, index) => ({
    source,
    field: range("field", index),
    method: range("method", index),
  }));
  return { entries, issues };
};
