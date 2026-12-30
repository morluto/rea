import { expect, it } from "vitest";

import {
  createUf2Decoder,
  UF2_MEMBERSHIP_WARNING,
  uf2SequenceWarning,
  hasUf2Block,
  UF2_MAX_FILE_BYTES,
  type Uf2Image,
} from "./uf2.js";
import {
  RP2040_FAMILY,
  RP2350_ARM_S_FAMILY,
  RP2XXX_ABSOLUTE_FAMILY,
  UF2_FLAGS,
  patternBytes,
  rp2350WorkaroundBlock,
  uf2Block,
  uf2File,
  uf2Image,
} from "./uf2.fixture.js";

const standaloneBlock = (
  address: number,
  payload: Uint8Array | readonly number[],
) => uf2Block({ address, payload, blockNo: 0, numBlocks: 1 });

const decode = (bytes: Uint8Array, chunkSize = bytes.length || 1) => {
  const decoder = createUf2Decoder(bytes.length);
  if (!decoder.ok) throw new Error(decoder.error.message);
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const written = decoder.value.write(
      bytes.subarray(offset, offset + chunkSize),
    );
    if (!written.ok) return written;
  }
  return decoder.value.finish();
};

const image = (bytes: Uint8Array, chunkSize?: number): Uf2Image => {
  const decoded = decode(bytes, chunkSize);
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

const regionFacts = ({ regions }: Uf2Image) =>
  regions.map(({ bytes, ...facts }) => ({ ...facts, length: bytes.length }));

it("recognizes only a complete first block with all three magic numbers", () => {
  const block = standaloneBlock(0x1000_0000, [1]);
  expect(hasUf2Block(block)).toBe(true);
  expect(hasUf2Block(block.subarray(0, 511))).toBe(false);
  for (const magics of [
    [0x0a32_4656, 0x9e5d_5157, 0x0ab1_6f30],
    [0x0a32_4655, 0x9e5d_5156, 0x0ab1_6f30],
    [0x0a32_4655, 0x9e5d_5157, 0x0ab1_6f31],
  ] as const)
    expect(
      hasUf2Block(
        uf2Block({
          address: 0,
          payload: [1],
          blockNo: 0,
          numBlocks: 1,
          magics,
        }),
      ),
    ).toBe(false);
});

it("joins one family's numbered blocks into a region across chunk boundaries", () => {
  const bytes = patternBytes(1000);
  const file = uf2File(uf2Image(RP2040_FAMILY, 0x1000_0000, bytes));
  const decoded = image(file, 7);
  expect(decoded.complete).toBe(true);
  expect(decoded.limitations).toEqual([]);
  expect(regionFacts(decoded)).toEqual([
    {
      familyId: RP2040_FAMILY,
      familyName: "RP2040",
      start: 0x1000_0000,
      end: 0x1000_03e7,
      length: 1000,
      blockCount: 4,
      firstFileBlock: 0,
      lastFileBlock: 3,
    },
  ]);
  const [region] = decoded.regions;
  if (region === undefined) throw new Error("Expected the complete UF2 region");
  expect(Buffer.compare(region.bytes, bytes)).toBe(0);
  expect(decoded.metadata).toEqual({
    kind: "uf2",
    block_count: 4,
    trailing_bytes: 0,
    invalid_block_count: 0,
    flash_block_count: 4,
    not_main_flash_block_count: 0,
    file_container_block_count: 0,
    md5_block_count: 0,
    extension_tag_block_count: 0,
    family_count: 1,
    family_name_registry: "microsoft/uf2 cf3bd7f9 utils/uf2families.json",
    numbering_group_count: 1,
    missing_block_count: 0,
    ambiguous_numbering_group_count: 0,
    repeated_block_count: 0,
    out_of_order_block_count: 0,
    block_number_out_of_range_count: 0,
    region_count: 1,
    data_bytes: 1000,
    duplicate_bytes: 0,
  });
});

it("keeps gaps between regions and sorts blocks that arrive out of order", () => {
  const payload = patternBytes(768);
  const [first, second, third, late] = [0, 1, 2, 3].map((blockNo) =>
    uf2Block({
      address: blockNo === 3 ? 0x1000_1000 : 0x1000_0000 + blockNo * 256,
      payload:
        blockNo === 3
          ? [0xaa, 0xbb]
          : payload.subarray(blockNo * 256, (blockNo + 1) * 256),
      blockNo,
      numBlocks: 4,
      familyId: RP2040_FAMILY,
    }),
  );
  const decoded = image(uf2File([late!, third!, first!, second!]));
  expect(Buffer.compare(decoded.regions[0]!.bytes, payload)).toBe(0);
  expect(regionFacts(decoded)).toEqual([
    expect.objectContaining({
      start: 0x1000_0000,
      end: 0x1000_02ff,
      blockCount: 3,
      firstFileBlock: 1,
      lastFileBlock: 3,
    }),
    expect.objectContaining({
      start: 0x1000_1000,
      end: 0x1000_1001,
      blockCount: 1,
      firstFileBlock: 0,
      lastFileBlock: 0,
    }),
  ]);
  expect(decoded.metadata).toMatchObject({
    out_of_order_block_count: 2,
    missing_block_count: 0,
    region_count: 2,
    data_bytes: 770,
  });
  expect(decoded.complete).toBe(true);
});

it("counts identical rewrites and refuses a conflicting rewrite of one address", () => {
  const first = uf2Block({
    address: 0x2000_0000,
    payload: [1, 2, 3, 4],
    blockNo: 0,
    numBlocks: 2,
    familyId: RP2040_FAMILY,
  });
  const same = uf2Block({
    address: 0x2000_0002,
    payload: [3, 4, 5],
    blockNo: 1,
    numBlocks: 2,
    familyId: RP2040_FAMILY,
  });
  const decoded = image(uf2File([first, same]));
  expect(decoded.metadata).toMatchObject({
    duplicate_bytes: 2,
    data_bytes: 5,
  });
  expect(
    Buffer.compare(decoded.regions[0]!.bytes, Uint8Array.from([1, 2, 3, 4, 5])),
  ).toBe(0);
  const different = uf2Block({
    address: 0x2000_0002,
    payload: [3, 9],
    blockNo: 1,
    numBlocks: 2,
    familyId: RP2040_FAMILY,
  });
  expect(decode(uf2File([first, different]))).toEqual({
    ok: false,
    error: {
      kind: "malformed",
      message: expect.stringMatching(
        /0xe48bff56\b.*RP2040.*0x20000003\b.*different values.*block 0\b.*0x04\b.*block 1\b.*0x09\b/iu,
      ),
    },
  });
});

it("keeps families apart even when they target the same addresses", () => {
  const absolute = rp2350WorkaroundBlock(false);
  const decoded = image(
    uf2File([
      absolute,
      ...uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(512, 1)),
      ...uf2Image(RP2350_ARM_S_FAMILY, 0x1000_0000, patternBytes(512, 2)),
    ]),
  );
  expect(
    decoded.regions.map(({ familyId, start, end }) => [familyId, start, end]),
  ).toEqual([
    [RP2040_FAMILY, 0x1000_0000, 0x1000_01ff],
    [RP2XXX_ABSOLUTE_FAMILY, 0x10ff_ff00, 0x10ff_ffff],
    [RP2350_ARM_S_FAMILY, 0x1000_0000, 0x1000_01ff],
  ]);
  expect(decoded.metadata).toMatchObject({
    family_count: 3,
    numbering_group_count: 3,
    missing_block_count: 0,
    duplicate_bytes: 0,
  });
  expect(decoded.complete).toBe(true);
  expect(decoded.limitations).toEqual([expect.stringContaining("RP2350-E10")]);
});

it.each([false, true])(
  "keeps the RP2350-E10 prefix bytes with extension tags %s",
  (tagged) => {
    const block = rp2350WorkaroundBlock(tagged);
    const decoded = image(uf2File([block]), 17);
    expect(decoded.complete).toBe(true);
    expect(decoded.metadata).toMatchObject({
      block_count: 1,
      flash_block_count: 1,
      numbering_group_count: 1,
      missing_block_count: 0,
      extension_tag_block_count: tagged ? 1 : 0,
      data_bytes: 256,
    });
    expect(decoded.regions[0]).toMatchObject({
      familyId: RP2XXX_ABSOLUTE_FAMILY,
      start: 0x10ff_ff00,
      end: 0x10ff_ffff,
    });
    expect(
      Buffer.compare(
        Buffer.from(decoded.regions[0]!.bytes),
        block.subarray(32, 288),
      ),
    ).toBe(0);
    expect(
      new DataView(block.buffer, block.byteOffset).getUint32(24, true),
    ).toBe(2);
    expect(decoded.limitations).toContainEqual(
      expect.stringContaining("RP2350-E10"),
    );
  },
);

it.each([
  ["missing family flag", 8, 0],
  ["nonflash flag", 8, UF2_FLAGS.familyId | UF2_FLAGS.notMainFlash],
  ["file-container flag", 8, UF2_FLAGS.familyId | UF2_FLAGS.fileContainer],
  ["MD5 flag", 8, UF2_FLAGS.familyId | UF2_FLAGS.md5],
  ["unknown flag", 8, UF2_FLAGS.familyId | 0x1000_0000],
  ["different payload length", 16, 255],
  ["different block number", 20, 1],
  ["different block count", 24, 3],
  ["different family", 28, RP2040_FAMILY],
  ["different first payload word", 32, 0xefef_efee],
  ["different middle payload word", 160, 0xefef_efee],
  ["different last payload byte", 284, 0xeeef_efef],
  ["different extension tag", 288, 0x1234_5604],
] as const)(
  "does not exempt an absolute block with %s",
  (_name, offset, value) => {
    const block = Buffer.from(rp2350WorkaroundBlock(true));
    block.writeUInt32LE(value, offset);
    const decoded = image(uf2File([block]));
    expect(decoded.metadata.missing_block_count).toBeGreaterThan(0);
    expect(decoded.complete).toBe(false);
    expect(decoded.limitations).not.toContainEqual(
      expect.stringContaining("RP2350-E10"),
    );
  },
);

it.each([false, true])(
  "counts ordinary absolute sequences beside the prefix in reverse order %s",
  (reverse) => {
    const marker = rp2350WorkaroundBlock(false);
    const ordinary = (blockNo: number) =>
      uf2Block({
        address: 0x10ff_fe00,
        payload: patternBytes(256),
        familyId: RP2XXX_ABSOLUTE_FAMILY,
        blockNo,
        numBlocks: 2,
      });
    const ordered = (blocks: Uint8Array[]) =>
      uf2File(reverse ? blocks.toReversed() : blocks);
    const complete = image(ordered([marker, ordinary(1)]));
    expect(complete.metadata.missing_block_count).toBe(0);
    expect(complete.complete).toBe(true);
    expect(complete.limitations).not.toContainEqual(
      expect.stringContaining("RP2350-E10"),
    );
    const missing = image(ordered([marker, ordinary(0)]));
    expect(missing.metadata.missing_block_count).toBe(1);
    expect(missing.complete).toBe(false);
    expect(missing.limitations).not.toContain(UF2_MEMBERSHIP_WARNING);

    const differentCount = image(
      ordered([
        marker,
        ...uf2Image(RP2XXX_ABSOLUTE_FAMILY, 0x1000_0000, patternBytes(768)),
      ]),
    );
    expect(differentCount.complete).toBe(true);
    expect(differentCount.limitations).toEqual([
      expect.stringContaining("RP2350-E10"),
    ]);
  },
);

it("still reports a missing firmware block after an RP2350-E10 prefix", () => {
  const firmware = uf2Image(
    RP2350_ARM_S_FAMILY,
    0x1000_0000,
    patternBytes(512),
  );
  const decoded = image(uf2File([rp2350WorkaroundBlock(true), firmware[0]!]));
  expect(decoded.metadata).toMatchObject({
    numbering_group_count: 2,
    missing_block_count: 1,
  });
  expect(decoded.complete).toBe(false);
});

it("names the LibreTiny families that the cited registry lists", () => {
  const families = new Map<number, string | null>([
    [0x9fff_d543, "RTL8710A"],
    [0x22e0_d6fc, "RTL8710B"],
    [0xe08f_7564, "RTL8720C"],
    [0x3379_cfe2, "RTL8720D"],
    [0x675a_40b0, "BK7231U"],
    [0x7b3e_f230, "BK7231N"],
    [0x6a82_cc42, "BK7251"],
    [0xde12_70b7, "BL602"],
    [0xa380_90a8, null],
  ]);
  const decoded = image(
    uf2File(
      [...families.keys()].flatMap((familyId) =>
        uf2Image(familyId, 0x0, patternBytes(256)),
      ),
    ),
  );
  expect(
    new Map(
      decoded.regions.map(({ familyId, familyName }) => [familyId, familyName]),
    ),
  ).toEqual(families);
});

it("reports numbered blocks that are absent and leaves coverage unknown", () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(1024));
  const decoded = image(uf2File([blocks[0]!, blocks[1]!, blocks[3]!]));
  expect(decoded.complete).toBe(false);
  expect(decoded.metadata).toMatchObject({
    missing_block_count: 1,
    region_count: 2,
  });
  expect(decoded.limitations).toEqual([
    expect.stringMatching(
      /1 block.*absent.*0xe48bff56.*4 numbered blocks.*3/iu,
    ),
  ]);
});

it("keeps equal-sized esptool copies complete and an identical resend complete", () => {
  const decoded = image(
    uf2File([
      ...uf2Image(0xc47e_5767, 0x0, patternBytes(512, 3)),
      ...uf2Image(0xc47e_5767, 0x8000, patternBytes(512, 4)),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    numbering_group_count: 1,
    repeated_block_count: 2,
    out_of_order_block_count: 1,
    missing_block_count: 0,
    ambiguous_numbering_group_count: 0,
    family_count: 1,
    region_count: 2,
  });
  expect(decoded.complete).toBe(true);
  expect(decoded.regions[1]?.familyName).toBe("ESP32S3");
  expect(decoded.limitations).toEqual([UF2_MEMBERSHIP_WARNING]);
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(512));
  const resent = image(uf2File([blocks[0]!, blocks[1]!, blocks[1]!]));
  expect(resent.complete).toBe(true);
  expect(resent.limitations).toEqual([]);
  expect(resent.metadata).toMatchObject({
    repeated_block_count: 1,
    duplicate_bytes: 256,
    ambiguous_numbering_group_count: 0,
  });
});

it("distinguishes separate one-block sequences from resends and excluded blocks", () => {
  const one = standaloneBlock(0x1000, [1]);
  const next = standaloneBlock(0x1001, [2]);
  const combined = image(uf2File([next, one]));
  expect(combined.metadata).toMatchObject({
    region_count: 1,
    family_count: 0,
    missing_block_count: 0,
    ambiguous_numbering_group_count: 0,
  });
  expect(combined.complete).toBe(true);
  expect([...combined.regions[0]!.bytes]).toEqual([1, 2]);
  const warning = uf2SequenceWarning(
    null,
    { declared: 1, address: 0x1001 },
    1,
    0x1000,
  );
  expect(combined.limitations).toEqual([warning]);
  expect(warning).toContain("0x00001001");
  expect(warning).toContain("0x00001000");

  const other = { address: 0x1001, payload: [2], blockNo: 0, numBlocks: 1 };
  for (const control of [
    one,
    uf2Block({ ...other, familyId: 0 }),
    uf2Block({ ...other, payload: [] }),
    uf2Block({ ...other, flags: UF2_FLAGS.notMainFlash }),
    uf2Block({ ...other, flags: UF2_FLAGS.fileContainer }),
    uf2Block({ ...other, blockNo: 2, numBlocks: 2 }),
  ]) {
    for (const pair of [
      [one, control],
      [control, one],
    ]) {
      expect(image(uf2File(pair)).limitations).not.toContainEqual(
        expect.stringContaining("0x00001001"),
      );
    }
  }
});

it("counts only nonempty flash payloads when inferring reuse of a block number", () => {
  const base = { blockNo: 0, numBlocks: 2, address: 0x1000, payload: [1] };
  const first = uf2Block(base);
  const second = uf2Block({
    ...base,
    blockNo: 1,
    address: 0x1001,
    payload: [2],
  });
  const repeat = uf2Block({ ...base, address: 0x1002, payload: [3] });
  for (const excluded of [
    uf2Block({ ...base, address: 0x1002, payload: [] }),
    uf2Block({ ...base, address: 0x1002, flags: UF2_FLAGS.fileContainer }),
  ]) {
    for (const blocks of [
      [excluded, first, second],
      [first, second, excluded],
    ]) {
      const captured = image(uf2File(blocks));
      expect(captured.metadata).toMatchObject({
        repeated_block_count: 1,
        ambiguous_numbering_group_count: 1,
        data_bytes: 2,
      });
      expect([...captured.regions[0]!.bytes]).toEqual([1, 2]);
      expect(captured.limitations).not.toContain(UF2_MEMBERSHIP_WARNING);
      expect(image(uf2File([...blocks, repeat])).limitations).toContain(
        UF2_MEMBERSHIP_WARNING,
      );
    }
  }
  const partial = image(uf2File([first, repeat]));
  expect(partial.metadata.missing_block_count).toBe(1);
  expect(partial.limitations).toContain(UF2_MEMBERSHIP_WARNING);
});

it("leaves coverage unknown when one copy of reused numbering lost a block", () => {
  const first = uf2Image(0xc47e_5767, 0x0, patternBytes(768, 5));
  const second = uf2Image(0xc47e_5767, 0x8000, patternBytes(768, 6));
  for (const lost of [first[1]!, second[2]!]) {
    const decoded = image(
      uf2File([...first, ...second].filter((block) => block !== lost)),
    );
    expect(decoded.complete).toBe(false);
    expect(decoded.metadata).toMatchObject({
      missing_block_count: 0,
      ambiguous_numbering_group_count: 1,
    });
    expect(decoded.limitations).toEqual([
      expect.stringMatching(
        /numbering.*complete.*0xc47e5767.*ESP32S3.*3.*1 address.*2/iu,
      ),
      UF2_MEMBERSHIP_WARNING,
    ]);
  }
});

it("excludes not-main-flash and file-container blocks from regions", () => {
  const flash = uf2Block({
    address: 0x0,
    payload: [1, 2],
    blockNo: 0,
    numBlocks: 3,
  });
  const comment = uf2Block({
    address: 0x0,
    payload: [9, 9, 9],
    blockNo: 1,
    numBlocks: 3,
    flags: UF2_FLAGS.notMainFlash,
  });
  const decoded = image(uf2File([flash, comment]));
  expect(regionFacts(decoded)).toEqual([
    {
      familyId: null,
      familyName: null,
      start: 0,
      end: 1,
      length: 2,
      blockCount: 1,
      firstFileBlock: 0,
      lastFileBlock: 0,
    },
  ]);
  expect(decoded.metadata).toMatchObject({
    not_main_flash_block_count: 1,
    flash_block_count: 1,
    family_count: 0,
    missing_block_count: 1,
  });
  expect(decoded.limitations).toContainEqual(
    expect.stringMatching(
      /1 UF2 block.*not main flash.*0x1.*3 payload bytes.*no region/iu,
    ),
  );
  const file = uf2Block({
    address: 0,
    payload: [0x41],
    blockNo: 2,
    numBlocks: 3,
    fileSize: 1,
    flags: UF2_FLAGS.fileContainer | UF2_FLAGS.notMainFlash,
  });
  const contained = image(uf2File([flash, comment, file]));
  expect(contained.complete).toBe(false);
  expect(contained.metadata).toMatchObject({
    file_container_block_count: 1,
    not_main_flash_block_count: 1,
    missing_block_count: 0,
    region_count: 1,
  });
  expect(contained.limitations).toContainEqual(
    expect.stringMatching(
      /1 UF2 block.*file containers.*0x1000.*not reconstructed/iu,
    ),
  );
});

it("counts a nonflash comment whose address cannot describe a flash range", () => {
  const flash = uf2Block({
    address: 0x1000,
    payload: [1, 2],
    blockNo: 0,
    numBlocks: 2,
  });
  const decode = (flags: number) =>
    image(
      uf2File([
        flash,
        uf2Block({
          address: 0xffffffff,
          payload: [3, 4],
          blockNo: 1,
          numBlocks: 2,
          flags,
        }),
      ]),
    );

  const comment = decode(UF2_FLAGS.notMainFlash);
  expect(comment.complete).toBe(true);
  expect(comment.metadata).toMatchObject({
    invalid_block_count: 0,
    missing_block_count: 0,
    not_main_flash_block_count: 1,
    flash_block_count: 1,
    region_count: 1,
  });
  expect(comment.regions.map(({ bytes }) => [...bytes])).toEqual([[1, 2]]);
  for (const flags of [0, UF2_FLAGS.notMainFlash | UF2_FLAGS.fileContainer]) {
    expect(decode(flags).metadata).toMatchObject({
      invalid_block_count: 1,
      missing_block_count: 1,
      not_main_flash_block_count: 0,
    });
  }
});

it("excludes invalid blocks and a truncated final block, leaving coverage unknown", () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(768));
  const badEnd = uf2Block({
    address: 0x1000_0100,
    payload: patternBytes(256),
    blockNo: 1,
    numBlocks: 3,
    familyId: RP2040_FAMILY,
    magics: [0x0a32_4655, 0x9e5d_5157, 0],
  });
  const oversized = uf2Block({
    address: 0x1000_0300,
    payload: [1],
    declaredSize: 477,
    blockNo: 2,
    numBlocks: 3,
    familyId: RP2040_FAMILY,
  });
  const wrapping = standaloneBlock(0xffff_ffff, [1, 2]);
  const decoded = image(
    uf2File([
      blocks[0]!,
      badEnd,
      blocks[2]!,
      oversized,
      wrapping,
      blocks[1]!.subarray(0, 100),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    block_count: 5,
    trailing_bytes: 100,
    invalid_block_count: 3,
    flash_block_count: 2,
    missing_block_count: 1,
    region_count: 2,
  });
  expect(decoded.complete).toBe(false);
  expect(decoded.limitations).toEqual([
    expect.stringMatching(/100 bytes.*512.byte block.*may be truncated/iu),
    expect.stringMatching(/3 UF2 block.*invalid.*block 1.*offset 512.*magic/iu),
    expect.stringMatching(
      /1 block.*absent.*0xe48bff56.*3 numbered blocks.*2/iu,
    ),
  ]);
});

it("reports block numbers outside their declared count", () => {
  const decoded = image(
    uf2File([
      uf2Block({ address: 0, payload: [1], blockNo: 1, numBlocks: 1 }),
      uf2Block({ address: 1, payload: [2], blockNo: 0, numBlocks: 0 }),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    block_number_out_of_range_count: 2,
    numbering_group_count: 0,
    region_count: 1,
    data_bytes: 2,
  });
  expect(decoded.complete).toBe(false);
});

it("counts MD5 and extension-tag flags as declared, unverified facts", () => {
  const decoded = image(
    uf2File([
      uf2Block({
        address: 0,
        payload: [1],
        blockNo: 0,
        numBlocks: 2,
        flags: UF2_FLAGS.md5,
      }),
      uf2Block({
        address: 1,
        payload: [2],
        blockNo: 1,
        numBlocks: 2,
        flags: UF2_FLAGS.extensionTags,
      }),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    md5_block_count: 1,
    extension_tag_block_count: 1,
    region_count: 1,
  });
  expect(decoded.complete).toBe(true);
  expect(decoded.limitations).toEqual([
    expect.stringMatching(
      /1.*MD5.*0x4000.*1.*extension.*0x8000.*not decoded or verified/iu,
    ),
  ]);
});

it("excludes a payload that overlaps the MD5 metadata of its block", () => {
  const block = (blockNo: number, length: number, flags: number) =>
    uf2Block({
      address: 0x1000 * (blockNo + 1),
      payload: patternBytes(length, blockNo),
      blockNo,
      numBlocks: 3,
      flags,
    });
  const decoded = image(
    uf2File([
      block(0, 452, UF2_FLAGS.md5),
      block(1, 453, UF2_FLAGS.md5),
      block(2, 476, 0),
    ]),
  );
  expect(decoded.regions.map(({ start, bytes }) => [start, bytes])).toEqual([
    [0x1000, patternBytes(452, 0)],
    [0x3000, patternBytes(476, 2)],
  ]);
  expect(decoded.complete).toBe(false);
  expect(decoded.limitations).toContainEqual(
    expect.stringMatching(/invalid.*block 1.*MD5/iu),
  );
});

it("accepts boundary blocks beside the invalid ones", () => {
  const decoded = image(
    uf2File([
      uf2Block({
        address: 0xffff_ffff - 475,
        payload: patternBytes(476),
        blockNo: 0,
        numBlocks: 3,
        familyId: RP2040_FAMILY,
      }),
      uf2Block({
        address: 0x1000_0000,
        payload: [],
        blockNo: 1,
        numBlocks: 3,
        familyId: RP2040_FAMILY,
      }),
      standaloneBlock(0xffff_ffff - 475, patternBytes(476, 1)),
      uf2Block({
        address: 0x1000_0000,
        payload: [7],
        blockNo: 2,
        numBlocks: 3,
        familyId: RP2040_FAMILY,
      }),
    ]),
  );
  expect(decoded.complete).toBe(true);
  expect(
    decoded.regions.map(({ familyId, start, end }) => [familyId, start, end]),
  ).toEqual([
    [null, 0xffff_fe24, 0xffff_ffff],
    [RP2040_FAMILY, 0x1000_0000, 0x1000_0000],
    [RP2040_FAMILY, 0xffff_fe24, 0xffff_ffff],
  ]);
  expect(decoded.metadata).toMatchObject({
    invalid_block_count: 0,
    flash_block_count: 4,
    family_count: 1,
    numbering_group_count: 2,
  });
});

it("refuses a larger file than its decoder admitted with a typed limit", () => {
  const block = standaloneBlock(0, [1]);
  const decoder = createUf2Decoder(511);
  if (!decoder.ok) throw new Error(decoder.error.message);
  expect(decoder.value.write(block)).toMatchObject({
    ok: false,
    error: { kind: "limit", boundary: "file-size" },
  });
});

it("refuses files above the fixed ceiling and more regions than retained", () => {
  expect(createUf2Decoder(UF2_MAX_FILE_BYTES + 1)).toMatchObject({
    ok: false,
    error: { kind: "limit", boundary: "file-size" },
  });
  const blocks = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      standaloneBlock(index * 2, [1]),
    );
  const accepted = decode(uf2File(blocks(65_536)), 512 * 1024);
  if (!accepted.ok) throw new Error(accepted.error.message);
  expect(accepted.value.metadata.region_count).toBe(65_536);
  expect(decode(uf2File(blocks(65_537)), 512 * 1024)).toMatchObject({
    ok: false,
    error: { kind: "limit", boundary: "capacity" },
  });
  const reversed = Array.from({ length: 70_000 }, (_, index) =>
    standaloneBlock((69_999 - index) * 4, [1, 2, 3, 4]),
  );
  const merged = decode(uf2File(reversed), 512 * 1024);
  if (!merged.ok) throw new Error(merged.error.message);
  expect(merged.value.metadata).toMatchObject({
    region_count: 1,
    data_bytes: 280_000,
  });
});

it("bounds numbering descriptions while retaining every group and payload", () => {
  const families = Array.from({ length: 9 }, (_, index) => 0x1009 - index);
  const decoded = image(
    uf2File([
      ...families.flatMap((familyId, index) =>
        [0, 8, 4].map((offset, ordinal) =>
          uf2Block({
            address: 0x0800_0000 + offset,
            payload: [index + ordinal + 1, 0xa5, 0x5a, 0xff],
            blockNo: ordinal === 2 ? 1 : 0,
            numBlocks: 3,
            familyId,
          }),
        ),
      ),
      uf2Block({
        address: 0x1000,
        payload: [0xde, 0xad, 0xbe, 0xef],
        blockNo: 0,
        numBlocks: 1,
        familyId: 0x2000,
      }),
    ]),
    37,
  );
  expect(decoded.metadata).toMatchObject({
    block_count: 28,
    flash_block_count: 28,
    family_count: 10,
    numbering_group_count: 10,
    missing_block_count: 9,
    ambiguous_numbering_group_count: 9,
    repeated_block_count: 9,
    out_of_order_block_count: 9,
    region_count: 10,
    data_bytes: 112,
    duplicate_bytes: 0,
  });
  expect(decoded.complete).toBe(false);
  expect(decoded.limitations).toEqual([
    "UF2 numbering declares 9 block(s) that are absent: " +
      "family 0x00001009 with 3 numbered blocks has 2 of them; " +
      "family 0x00001008 with 3 numbered blocks has 2 of them; " +
      "family 0x00001007 with 3 numbered blocks has 2 of them; " +
      "family 0x00001006 with 3 numbered blocks has 2 of them; and 5 more.",
    "UF2 numbering cannot show that every copy of a block sequence is complete: " +
      "family 0x00001009 with 3 numbered blocks has some numbers at 1 address(es) and others at 2; " +
      "family 0x00001008 with 3 numbered blocks has some numbers at 1 address(es) and others at 2; " +
      "family 0x00001007 with 3 numbered blocks has some numbers at 1 address(es) and others at 2; " +
      "family 0x00001006 with 3 numbered blocks has some numbers at 1 address(es) and others at 2; and 5 more.",
    UF2_MEMBERSHIP_WARNING,
  ]);
  expect(regionFacts(decoded)).toEqual([
    ...families.toReversed().map((familyId) => {
      const fileIndex = families.indexOf(familyId) * 3;
      return {
        familyId,
        familyName: null,
        start: 0x0800_0000,
        end: 0x0800_000b,
        length: 12,
        blockCount: 3,
        firstFileBlock: fileIndex,
        lastFileBlock: fileIndex + 2,
      };
    }),
    {
      familyId: 0x2000,
      familyName: null,
      start: 0x1000,
      end: 0x1003,
      length: 4,
      blockCount: 1,
      firstFileBlock: 27,
      lastFileBlock: 27,
    },
  ]);
  expect(decoded.regions.map((region) => [...region.bytes])).toEqual([
    ...families.toReversed().map((familyId) => {
      const index = families.indexOf(familyId);
      return [
        index + 1,
        0xa5,
        0x5a,
        0xff,
        index + 3,
        0xa5,
        0x5a,
        0xff,
        index + 2,
        0xa5,
        0x5a,
        0xff,
      ];
    }),
    [0xde, 0xad, 0xbe, 0xef],
  ]);
});

it("reports undefined UF2 flag bits as unknown coverage", () => {
  const decoded = image(
    uf2File([
      uf2Block({
        address: 0x1000_0000,
        payload: [1, 2, 3, 4],
        blockNo: 0,
        numBlocks: 2,
        familyId: RP2040_FAMILY,
      }),
      uf2Block({
        address: 0x1000_0004,
        payload: [5, 6, 7, 8],
        blockNo: 1,
        numBlocks: 2,
        familyId: RP2040_FAMILY,
        flags: 0x2,
      }),
    ]),
  );
  expect(decoded.complete).toBe(false);
  expect(decoded.limitations).toEqual([
    "1 UF2 block(s) set undefined UF2 flag bits (0x2); the first is block 1 at byte offset 512 with flags 0x2002. Those bits are not interpreted.",
  ]);
});

it("reports the union of undefined UF2 flag bits and the first block that sets them", () => {
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(1024));
  const setFlags = (index: number, flags: number) => {
    const block = blocks[index];
    if (block === undefined) throw new Error("Expected a UF2 block");
    new DataView(block.buffer, block.byteOffset).setUint32(
      8,
      flags >>> 0,
      true,
    );
  };
  setFlags(0, UF2_FLAGS.familyId | 0x4);
  setFlags(1, UF2_FLAGS.familyId | 0x4 | 0x8000_0000);
  setFlags(3, UF2_FLAGS.familyId | 0x100);
  const decoded = image(uf2File(blocks));
  expect(decoded.complete).toBe(false);
  expect(decoded.limitations).toEqual([
    "3 UF2 block(s) set undefined UF2 flag bits (0x80000104); the first is block 0 at byte offset 0 with flags 0x2004. Those bits are not interpreted.",
  ]);
  expect(decoded.metadata).toMatchObject({
    block_count: 4,
    flash_block_count: 4,
    region_count: 1,
  });
});
