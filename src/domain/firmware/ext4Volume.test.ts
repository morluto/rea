import { describe, expect, it } from "vitest";

import { buildExt4Image } from "../../../tests/fixtures/ext4Image.js";
import { readExt4Superblock } from "./ext4Image.js";
import { Ext4Volume, type Ext4Segment } from "./ext4Volume.js";

const readSegments = async (
  bytes: Buffer,
  inodeNumber: number,
): Promise<Ext4Segment[]> => {
  const source = {
    fileSize: bytes.length,
    read: async (offset: number, length: number) =>
      bytes.subarray(offset, offset + length),
    chargeMapping: () => {},
  };
  const volume = new Ext4Volume(
    await readExt4Superblock(bytes.length, source.read),
    source,
  );
  const segments: Ext4Segment[] = [];
  for await (const segment of volume.segments(await volume.inode(inodeNumber)))
    segments.push(segment);
  return segments;
};

describe("Ext4Volume extent header capacity", () => {
  it("reads the fixture file when the declared capacity matches the inode", async () => {
    const { bytes, inodes } = buildExt4Image([
      { path: "value", data: Buffer.alloc(1024, 0x41) },
    ]);
    const segments = await readSegments(bytes, inodes.get("value")!);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.length).toBe(1024);
  });

  it.each([
    { name: "below the entry count", capacity: 0 },
    { name: "above the header's record space", capacity: 5 },
  ])("rejects a capacity $name", async ({ capacity }) => {
    const { bytes, inodes, inodeOffset } = buildExt4Image([
      { path: "value", data: Buffer.alloc(1024, 0x41) },
    ]);
    const inode = inodes.get("value")!;
    bytes.writeUInt16LE(capacity, inodeOffset(inode) + 0x28 + 4);
    await expect(readSegments(bytes, inode)).rejects.toMatchObject({
      kind: "malformed",
      failure: { format: "ext4", field: "extent_header" },
    });
  });
});
