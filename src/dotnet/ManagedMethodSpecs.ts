import { isManagedUserStringLoad } from "../domain/managed/managedMemberInstructionFacts.js";
import { readMemberReferenceRowFacts } from "../domain/managed/managedMemberReferenceRows.js";
import { readMethodDefinitionRow } from "./ManagedMethodDefinitionRows.js";
import { createHash } from "node:crypto";
import type { ManagedParseIssue } from "../domain/managed/managedArtifact.js";
import {
  methodGenericArity,
  specSignatureFacts,
  type SignatureTypeName,
  type DecodedMethod,
  type MemberCore,
} from "../domain/managed/managedMemberInspectorCore.js";
import {
  MANAGED_CODED_INDEXES,
  type ManagedMetadataLayout,
} from "../domain/managed/managedMetadataLayout.js";
import {
  decodeMetadataCodedIndex,
  type MetadataTokenFact,
  metadataRowCursor,
  readMetadataBlob,
} from "../domain/managed/managedMetadataHeaps.js";
import {
  managedFailure,
  readManagedValue,
} from "../domain/managed/managedReaderFailure.js";

export const methodSpecMethod = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  row: number,
): {
  readonly method: ReturnType<typeof decodeMetadataCodedIndex>;
  readonly methodRaw: number;
  readonly instantiation: number;
  readonly offset: number;
} => {
  const cursor = metadataRowCursor(bytes, layout, 0x2b, row);
  const methodRaw = cursor.readIndex(layout.codedIndexSize("MethodDefOrRef"));
  const instantiation = cursor.readIndex(layout.blobIndexSize);
  return {
    method: decodeMetadataCodedIndex(
      methodRaw,
      MANAGED_CODED_INDEXES.MethodDefOrRef.bits,
      MANAGED_CODED_INDEXES.MethodDefOrRef.tables,
      layout.rowCounts,
    ),
    methodRaw,
    instantiation,
    offset: cursor.start,
  };
};

export const edgeTargets = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  methods: readonly DecodedMethod[],
  cores: readonly ReadonlyMap<string, MemberCore>[],
  signatureTypeName: SignatureTypeName,
): {
  readonly members: ReadonlyMap<string, MemberCore>;
  readonly issues: readonly ManagedParseIssue[];
} => {
  const members = new Map(cores.flatMap((core) => [...core]));
  const issues: ManagedParseIssue[] = [];
  const seen = new Set<string>();
  const arities = new Map<string, number | null>();
  for (const { tokenInstructions } of methods)
    for (const { opcode, reference } of tokenInstructions) {
      if (
        reference.table !== 0x2b ||
        isManagedUserStringLoad(opcode) ||
        seen.has(reference.token)
      )
        continue;
      seen.add(reference.token);
      readManagedValue(
        () =>
          readMethodSpec(
            { bytes, layout, members, issues, arities, signatureTypeName },
            reference,
          ),
        issues,
      );
    }
  return { members, issues };
};

const readMethodSpec = (
  {
    bytes,
    layout,
    members,
    issues,
    arities,
    signatureTypeName,
  }: {
    readonly bytes: Buffer;
    readonly layout: ManagedMetadataLayout;
    readonly members: Map<string, MemberCore>;
    readonly issues: ManagedParseIssue[];
    readonly arities: Map<string, number | null>;
    readonly signatureTypeName: SignatureTypeName;
  },
  reference: MetadataTokenFact,
): void => {
  const { token, row } = reference;
  const scope = `metadata.MethodSpec:${token}`;
  const { method, methodRaw, instantiation, offset } = methodSpecMethod(
    bytes,
    layout,
    row,
  );
  if (method.kind !== "valid")
    issues.push({
      code: "invalid-row",
      scope,
      offset,
      detail:
        method.kind === "null"
          ? "MethodSpec method coded index 0x0 is null, but the Method column must reference a row"
          : `MethodSpec method coded index 0x${methodRaw.toString(16)} is invalid: ${method.reason}`,
    });
  const methodReference = method.kind === "valid" ? method : null;
  const target =
    methodReference === null ? undefined : members.get(methodReference.token);
  if (target !== undefined && target.kind !== "field")
    members.set(token, {
      ...target,
      token,
      rowResolved: false,
      identitySha256: null,
    });
  const instantiationFacts = specSignatureFacts(
    layout,
    readMetadataBlob(bytes, layout, instantiation),
    { form: "instantiation", scope, offset },
    signatureTypeName,
  );
  const { types } = instantiationFacts;
  if (methodReference === null) return;
  const generic = methodReference.token;
  if (target?.genericArity === undefined && !arities.has(generic))
    arities.set(
      generic,
      methodGenericArity(
        layout,
        methodSignatureBlob(bytes, layout, methodReference),
      ),
    );
  const arity =
    target?.genericArity === undefined
      ? (arities.get(generic) ?? null)
      : target.genericArity;
  if (arity !== types.length)
    throw managedFailure(
      "invalid-row",
      scope,
      arity === null
        ? "MethodSpec method does not have a decodable method signature"
        : `MethodSpec supplies ${String(types.length)} type argument(s), but its method declares ${String(arity)} generic parameter(s)`,
      offset,
    );
  if (
    target !== undefined &&
    target.kind === "method" &&
    (target.identitySha256 != null || target.rowResolved === true) &&
    instantiationFacts.resolvedSha256 !== null
  )
    members.set(token, {
      ...target,
      token,
      rowResolved: true,
      genericMethodToken: generic,
      identitySha256:
        target.identitySha256 == null
          ? null
          : createHash("sha256")
              .update("managed-method-instantiation-v1\0")
              .update(Buffer.from(target.identitySha256, "hex"))
              .update(Buffer.from(instantiationFacts.resolvedSha256, "hex"))
              .digest("hex"),
    });
};

const methodSignatureBlob = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  { table, row }: Pick<MetadataTokenFact, "table" | "row">,
): Buffer => {
  let signatureIndex: number;
  if (table === 6) {
    signatureIndex = readMethodDefinitionRow(bytes, layout, row).signatureIndex;
  } else {
    signatureIndex = readMemberReferenceRowFacts(
      bytes,
      layout,
      row,
    ).signatureIndex;
  }
  return readMetadataBlob(bytes, layout, signatureIndex);
};
