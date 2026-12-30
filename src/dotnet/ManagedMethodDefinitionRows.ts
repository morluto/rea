import {
  metadataRowOffset,
  type ManagedMetadataLayout,
} from "../domain/managed/managedMetadataLayout.js";
import {
  metadataIndexAt,
  metadataRowCursor,
  metadataToken,
  readRequiredMetadataName,
} from "../domain/managed/managedMetadataHeaps.js";

export interface ManagedMethodImplementationFlags {
  readonly codeType: "il" | "native" | "optil" | "runtime";
  readonly managedKind: "managed" | "unmanaged";
  readonly pinvokeFlag: boolean;
  readonly internalCall: boolean;
}

const METHOD_CODE_TYPES = ["il", "native", "optil", "runtime"] as const;

export const readMethodDefinitionRow = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  row: number,
): {
  readonly token: string;
  readonly rowOffset: number;
  readonly rva: number;
  readonly implFlags: number;
  readonly flags: number;
  readonly nameIndex: number;
  readonly nameOffset: number;
  readonly signatureIndex: number;
  readonly implementation: ManagedMethodImplementationFlags;
} => {
  const cursor = metadataRowCursor(bytes, layout, 6, row);
  const rva = cursor.u32();
  const implFlags = cursor.u16();
  const flags = cursor.u16();
  return {
    token: metadataToken(6, row),
    rowOffset: cursor.start,
    rva,
    implFlags,
    flags,
    nameOffset: cursor.offset,
    nameIndex: cursor.readIndex(layout.stringIndexSize),
    signatureIndex: cursor.readIndex(layout.blobIndexSize),
    implementation: {
      codeType: METHOD_CODE_TYPES[(implFlags & 0x0003) as 0 | 1 | 2 | 3],
      managedKind: (implFlags & 0x0004) === 0 ? "managed" : "unmanaged",
      pinvokeFlag: (flags & 0x2000) !== 0,
      internalCall: (implFlags & 0x1000) !== 0,
    },
  };
};

export const readMethodParamList = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  row: number,
): { readonly raw: number; readonly offset: number } => {
  const offset =
    metadataRowOffset(layout, 6, row) +
    8 +
    layout.stringIndexSize +
    layout.blobIndexSize;
  return {
    raw: metadataIndexAt(bytes, offset, layout.tableIndexSize(8)),
    offset,
  };
};

export const readMethodDefinitionName = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  definition: Pick<
    ReturnType<typeof readMethodDefinitionRow>,
    "token" | "nameIndex" | "nameOffset"
  >,
): string =>
  readRequiredMetadataName(
    bytes,
    layout,
    "MethodDef",
    definition.token,
    definition,
  );
