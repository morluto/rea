import { createHash } from "node:crypto";

import { managedDecodeBudget } from "./managedDecodeBudget.js";
import type { ManagedParseIssue } from "./managedArtifact.js";
import {
  fullName,
  type parseTypes,
  type ManagedType,
  type SignatureTypeName,
  type DeclarationTypeName,
} from "./managedMemberInspectorCore.js";
import type { ManagedTypeReferenceLookup } from "./managedTypeReferences.js";
import type { ManagedMetadataLayout } from "./managedMetadataLayout.js";
import { managedFailure, readManagedValue } from "./managedReaderFailure.js";

const TYPE_REF = 1;
const TYPE_DEF = 2;
interface TypeLink {
  readonly namespace: string;
  readonly name: string;
  readonly enclosingRow: number | null;
}

export const MAX_TYPE_NESTING_DEPTH = 64;

const TOP_LEVEL = Buffer.from([0]);
const NESTED = Buffer.from([1]);
const NAME_SEPARATOR = Buffer.from([0]);

interface NamedRow {
  readonly digest: Buffer;
  readonly name: string;
  readonly depth: number;
}

export const nestedTypeNames = (
  link: (row: number) => TypeLink | null,
  retain: (bytes?: number) => void,
): ((row: number) => NamedRow | null) => {
  const named = new Map<number, NamedRow | null>();
  const remember = (row: number, value: NamedRow | null): void => {
    retain();
    named.set(row, value);
  };
  const links = new Map<number, TypeLink | null>();
  const readLink = (row: number): TypeLink | null => {
    const known = links.get(row);
    if (known !== undefined) return known;
    const read = link(row);
    retain();
    links.set(row, read);
    return read;
  };
  return (row) => {
    const path: { readonly row: number; readonly link: TypeLink }[] = [];
    const seen = new Set<number>();
    let outer: NamedRow | null = null;
    for (let current: number | null = row; current !== null;) {
      const known = named.get(current);
      if (known !== undefined) {
        if (known === null) {
          for (const step of path) remember(step.row, null);
          return null;
        }
        outer = known;
        break;
      }
      if (seen.has(current)) {
        for (const step of path) remember(step.row, null);
        return null;
      }
      if (path.length === MAX_TYPE_NESTING_DEPTH) {
        remember(row, null);
        return null;
      }
      const step = readLink(current);
      if (step === null) {
        remember(current, null);
        for (const visited of path) remember(visited.row, null);
        return null;
      }
      seen.add(current);
      path.push({ row: current, link: step });
      current = step.enclosingRow;
    }
    let inner: NamedRow | null = outer;
    let exceeded = false;
    for (const step of path.reverse()) {
      const depth = (inner?.depth ?? 0) + 1;
      exceeded ||= depth > MAX_TYPE_NESTING_DEPTH;
      if (exceeded) {
        remember(step.row, null);
        continue;
      }
      const hash = createHash("sha256");
      if (inner === null) hash.update(TOP_LEVEL);
      else hash.update(NESTED).update(inner.digest);
      hash
        .update(step.link.namespace)
        .update(NAME_SEPARATOR)
        .update(step.link.name);
      const ownLength =
        step.link.namespace.length +
        step.link.name.length +
        Number(step.link.namespace.length > 0);
      retain(((inner?.name.length ?? -1) + 1 + ownLength) * 6 + 2);
      const ownName = fullName(step.link.namespace, step.link.name);
      const name = inner === null ? ownName : `${inner.name}/${ownName}`;
      inner = { digest: hash.digest(), name, depth };
      remember(step.row, inner);
    }
    return exceeded ? null : inner;
  };
};

export const managedSignatureTypeNames = (
  layout: ManagedMetadataLayout,
  issues: ManagedParseIssue[],
  parsedTypes: Pick<ReturnType<typeof parseTypes>, "types" | "nesting">,
  reference: ManagedTypeReferenceLookup,
): {
  readonly operand: SignatureTypeName;
  readonly declaration: DeclarationTypeName;
  readonly displayName: (
    operand: Parameters<SignatureTypeName>[0],
  ) => string | null;
} => {
  const retain = (bytes = 128) =>
    managedDecodeBudget(layout).reserve(bytes, null);
  managedDecodeBudget(layout).reserve(parsedTypes.types.length * 128, null);
  const types = new Map<number, ManagedType>();
  for (const { row, type } of parsedTypes.types) types.set(row, type);
  const definitions = nestedTypeNames((row) => {
    if (!parsedTypes.nesting.complete) return null;
    const type = types.get(row);
    if (
      type === undefined &&
      (row < 1 || row > (layout.table(TYPE_DEF)?.rowCount ?? 0))
    ) {
      readManagedValue(() => {
        throw managedFailure(
          "invalid-row",
          `metadata.signature.type:${TYPE_DEF}:${row}`,
          `Signature references an unavailable TypeDef row ${row}`,
        );
      }, issues);
      return null;
    }
    if (type === undefined) return null;
    const enclosingRow = parsedTypes.nesting.enclosing.get(row) ?? null;
    // ECMA-335 TypeAttributes.VisibilityMask: 0/1 are top-level, 2..7 nested.
    const nested = (type.flags & 0x7) >= 2;
    if (nested !== (enclosingRow !== null)) {
      managedDecodeBudget(layout).reserve(512, type.row_offset);
      readManagedValue(() => {
        throw managedFailure(
          "invalid-row",
          `metadata.TypeDef:${type.token}`,
          nested
            ? `Nested TypeDef ${type.token} has no NestedClass enclosing entry`
            : `Top-level TypeDef ${type.token} has a NestedClass enclosing entry`,
          type.row_offset,
        );
      }, issues);
      return null;
    }
    return {
      namespace: type.namespace,
      name: type.name,
      enclosingRow,
    };
  }, retain);
  const references = nestedTypeNames((row) => {
    const value = reference(row);
    return value?.scopeValid === true ? value : null;
  }, retain);
  const names = new Map<number, NamedRow | null>();
  const nameFor = (
    key: number,
    table: number | undefined,
    row: number,
  ): NamedRow | null => {
    let named = names.get(key);
    if (named === undefined) {
      managedDecodeBudget(layout).reserve(256, null);
      named =
        table === TYPE_DEF
          ? definitions(row)
          : table === TYPE_REF
            ? references(row)
            : null;
      names.set(key, named);
    }
    return named;
  };
  return {
    operand: ({ value, coordinate }) =>
      nameFor(value, coordinate.table, coordinate.row)?.digest ?? null,
    declaration: (table, row) =>
      nameFor(row * 4 + Number(table === TYPE_REF), table, row)?.digest ?? null,
    displayName: ({ value, coordinate }) =>
      nameFor(value, coordinate.table, coordinate.row)?.name ?? null,
  };
};
