import type { ManagedMetadataLayout } from "../domain/managed/managedMetadataLayout.js";
import {
  metadataRowCursor,
  metadataToken,
  readRequiredMetadataName,
} from "../domain/managed/managedMetadataHeaps.js";

export const readFieldDefinitionRow = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  row: number,
): {
  readonly token: string;
  readonly rowOffset: number;
  readonly flags: number;
  readonly nameIndex: number;
  readonly nameOffset: number;
  readonly signatureIndex: number;
} => {
  const cursor = metadataRowCursor(bytes, layout, 4, row);
  return {
    token: metadataToken(4, row),
    rowOffset: cursor.start,
    flags: cursor.u16(),
    nameOffset: cursor.offset,
    nameIndex: cursor.readIndex(layout.stringIndexSize),
    signatureIndex: cursor.readIndex(layout.blobIndexSize),
  };
};

export const readFieldDefinitionName = (
  bytes: Buffer,
  layout: ManagedMetadataLayout,
  definition: Pick<
    ReturnType<typeof readFieldDefinitionRow>,
    "token" | "nameIndex" | "nameOffset"
  >,
): string =>
  readRequiredMetadataName(
    bytes,
    layout,
    "Field",
    definition.token,
    definition,
  );
