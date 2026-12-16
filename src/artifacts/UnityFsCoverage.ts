import type { FileHandle } from "node:fs/promises";
import { unaccountedBytes } from "../domain/unaccountedBytes.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";

/** Limitations for bundle bytes no header, table, block or file entry accounts for. */
export const unityFsCoverageLimitations = async (input: {
  readonly handle: Pick<FileHandle, "read">;
  readonly header: {
    readonly declaredSize: number;
    readonly compressedBlocksInfoSize: number;
    readonly uncompressedBlocksInfoSize: number;
  };
  readonly layout: {
    readonly afterFixed: number;
    readonly afterHeader: number;
    readonly blocksInfoOffset: number;
  };
  readonly unalignedDataStart: number;
  readonly dataStart: number;
  readonly compressedBytes: number;
  readonly streamSize: number;
  readonly nodes: readonly {
    readonly offset: number;
    readonly size: number;
    readonly flags: number;
  }[];
  readonly tableEnd: number;
  readonly signal: AbortSignal | undefined;
}): Promise<readonly string[]> => {
  const { header, layout, dataStart } = input;
  const padding = [
    { offset: layout.afterFixed, size: layout.afterHeader - layout.afterFixed },
    {
      offset: input.unalignedDataStart,
      size: dataStart - input.unalignedDataStart,
    },
  ];
  let nonzero = 0;
  let firstNonzero: number | null = null;
  for (const range of padding) {
    if (range.size <= 0) continue;
    const bytes = await readArtifactFileBytes(
      "unityfs",
      input.handle,
      range.offset,
      range.size,
      header.declaredSize,
      input.signal,
    );
    bytes.forEach((byte, index) => {
      if (byte === 0) return;
      nonzero++;
      firstNonzero ??= range.offset + index;
    });
  }
  const fileGap = unaccountedBytes(layout.afterHeader, header.declaredSize, [
    {
      offset: layout.blocksInfoOffset,
      size: header.compressedBlocksInfoSize,
    },
    { offset: dataStart, size: input.compressedBytes },
    ...padding,
  ]);
  const streamGap = unaccountedBytes(
    0,
    input.streamSize,
    input.nodes.filter((node) => (node.flags & 1) === 0),
  );
  const tableSlack = header.uncompressedBlocksInfoSize - input.tableEnd;
  return [
    ...(firstNonzero === null
      ? []
      : [
          `${String(nonzero)} nonzero byte(s) in UnityFS alignment padding, the first at offset ${String(firstNonzero)}, were not exposed as entries.`,
        ]),
    ...(fileGap.firstOffset === null
      ? []
      : [
          `${String(fileGap.bytes)} byte(s) in ${String(fileGap.ranges)} range(s), the first at offset ${String(fileGap.firstOffset)}, lie inside the declared UnityFS bundle outside the blocks-info table, alignment padding and every data block and were not exposed as entries.`,
        ]),
    ...(tableSlack <= 0
      ? []
      : [
          `${String(tableSlack)} byte(s) after the last UnityFS directory node in the blocks-info table, starting at table offset ${String(input.tableEnd)}, were not exposed as entries.`,
        ]),
    ...(streamGap.firstOffset === null
      ? []
      : [
          `${String(streamGap.bytes)} byte(s) in ${String(streamGap.ranges)} range(s) of the decoded UnityFS stream, the first at stream offset ${String(streamGap.firstOffset)}, lie outside every file entry and were not exposed as entries.`,
        ]),
  ];
};
