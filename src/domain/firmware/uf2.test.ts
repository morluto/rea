import { expect, it } from "vitest";

import {
  createUf2Decoder,
  hasUf2Block,
  UF2_MAX_EXTENSION_TAGS,
  UF2_MAX_FILE_BYTES,
  type Uf2Image,
} from "./uf2.js";
import {
  RP2040_FAMILY,
  RP2350_ARM_S_FAMILY,
  RP2XXX_ABSOLUTE_FAMILY,
  UF2_FLAGS,
  patternBytes,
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
    extension_tags: [],
    extension_tags_omitted: 0,
    extension_tag_malformed_block_count: 0,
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
  // A Pico SDK universal image: an RP2350 absolute block, then RP2040 and RP2350 images.
  const absolute = uf2Block({
    address: 0x10ff_ff00,
    payload: new Uint8Array(256).fill(0xef),
    blockNo: 0,
    numBlocks: 2,
    familyId: RP2XXX_ABSOLUTE_FAMILY,
  });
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
    missing_block_count: 1,
    duplicate_bytes: 0,
  });
  expect(decoded.complete).toBe(false);
  expect(decoded.limitations).toEqual([
    expect.stringMatching(
      /1 block.*absent.*0xe48bff57.*2 numbered blocks.*1/iu,
    ),
  ]);
});

it("names the LibreTiny families that the cited registry lists", () => {
  // LibreTiny also builds LN882H (0xa38090a8), which that registry omits.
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
  // esptool numbers each merged file from 0, so equal-sized files reuse numbers.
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
  // A block sent twice to its own address is one block, not a second copy.
  const blocks = uf2Image(RP2040_FAMILY, 0x1000_0000, patternBytes(512));
  const resent = image(uf2File([blocks[0]!, blocks[1]!, blocks[1]!]));
  expect(resent.complete).toBe(true);
  expect(resent.metadata).toMatchObject({
    repeated_block_count: 1,
    duplicate_bytes: 256,
    ambiguous_numbering_group_count: 0,
  });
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

it("counts the MD5 flag as a declared, unverified fact", () => {
  const decoded = image(
    uf2File([
      uf2Block({
        address: 0,
        payload: [1],
        blockNo: 0,
        numBlocks: 1,
        flags: UF2_FLAGS.md5,
      }),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    md5_block_count: 1,
    extension_tag_block_count: 0,
    extension_tags: [],
    region_count: 1,
  });
  expect(decoded.complete).toBe(true);
  expect(decoded.limitations).toEqual([
    expect.stringMatching(/1.*MD5.*0x4000.*not decoded or verified/iu),
  ]);
});

/** One extension tag: size byte (header included), 24-bit type, data, padding. */
const tag = (type: number, data: Uint8Array | readonly number[]): number[] => {
  const bytes = Array.from(data);
  const total = 4 + bytes.length;
  const padding = (4 - (total % 4)) % 4;
  return [
    total,
    type & 0xff,
    (type >> 8) & 0xff,
    (type >> 16) & 0xff,
    ...bytes,
    ...Array<number>(padding).fill(0),
  ];
};
const text = (value: string): number[] => [...Buffer.from(value, "utf8")];
const END_OF_TAGS = [0, 0, 0, 0];

/** A 4-byte-aligned payload whose extension tags follow it, as the spec lays them out. */
const taggedBlock = (
  payload: readonly number[],
  tags: readonly number[],
  blockNo = 0,
  numBlocks = 1,
) =>
  uf2Block({
    address: 0x1000_0000 + blockNo * payload.length,
    payload: [...payload, ...tags],
    declaredSize: payload.length,
    blockNo,
    numBlocks,
    flags: UF2_FLAGS.extensionTags,
  });

it("decodes the specification's extension tags and keeps repeats as one entry", () => {
  // The bytes are the example in the UF2 specification's extension tag section.
  const tags = [
    ...tag(0x9f_c7bc, text("0.1.2")),
    ...tag(0x65_0d9d, text("ACME Toaster mk3")),
    ...END_OF_TAGS,
  ];
  expect(tags.slice(0, 12)).toEqual([
    0x09, 0xbc, 0xc7, 0x9f, 0x30, 0x2e, 0x31, 0x2e, 0x32, 0, 0, 0,
  ]);
  const payload = [1, 2, 3, 4];
  const decoded = image(
    uf2File([
      taggedBlock(payload, tags, 0, 2),
      taggedBlock(payload, tags, 1, 2),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    extension_tag_block_count: 2,
    extension_tag_malformed_block_count: 0,
    extension_tags_omitted: 0,
    extension_tags: [
      {
        tag: 0x9f_c7bc,
        name: "firmware version",
        size: 5,
        text: "0.1.2",
        hex: null,
        block_count: 2,
      },
      {
        tag: 0x65_0d9d,
        name: "device description",
        size: 16,
        text: "ACME Toaster mk3",
        hex: null,
        block_count: 2,
      },
    ],
  });
  expect(decoded.limitations).toEqual([]);
});

it("keeps non-text and custom tags as their bytes in file order", () => {
  const decoded = image(
    uf2File([
      taggedBlock(
        [9, 9, 9, 9],
        [
          ...tag(0x0b_e9f7, [0x00, 0x10, 0x00, 0x00]),
          ...tag(0xb4_6db0, [0xde, 0xad, 0xbe, 0xef]),
          ...tag(0x12_3456, [0xff]),
          // Invalid UTF-8 in a text tag falls back to bytes.
          ...tag(0x9f_c7bc, [0xc3, 0x28]),
          ...END_OF_TAGS,
        ],
      ),
    ]),
  );
  expect(decoded.metadata.extension_tags).toEqual([
    {
      tag: 0x0b_e9f7,
      name: "page size",
      size: 4,
      text: null,
      hex: "00100000",
      block_count: 1,
    },
    {
      tag: 0xb4_6db0,
      name: "SHA-2 checksum",
      size: 4,
      text: null,
      hex: "deadbeef",
      block_count: 1,
    },
    {
      tag: 0x12_3456,
      name: null,
      size: 1,
      text: null,
      hex: "ff",
      block_count: 1,
    },
    {
      tag: 0x9f_c7bc,
      name: "firmware version",
      size: 2,
      text: null,
      hex: "c328",
      block_count: 1,
    },
  ]);
});

it("counts a damaged tag chain without guessing, and keeps the tags before the fault", () => {
  const good = tag(0x9f_c7bc, text("1.0.0"));
  const decoded = image(
    uf2File([
      // The second tag declares a size past the data area.
      uf2Block({
        address: 0x1000_2000,
        payload: [
          ...Array<number>(256).fill(0xaa),
          ...good,
          0xff,
          0x9d,
          0x0d,
          0x65,
        ],
        declaredSize: 256,
        blockNo: 0,
        numBlocks: 4,
        flags: UF2_FLAGS.extensionTags,
      }),
      // A tag size under its own 4-byte header.
      taggedBlock([1, 2, 3, 4], [...good, 0x03, 0x9d, 0x0d, 0x65], 1, 4),
      // A payload size that leaves the tags off a 4-byte boundary.
      uf2Block({
        address: 0x1000_0000 + 256,
        payload: [1, 2, 3, ...good],
        declaredSize: 3,
        blockNo: 2,
        numBlocks: 4,
        flags: UF2_FLAGS.extensionTags,
      }),
      // A chain that ends with the data area, without a terminating zero.
      uf2Block({
        address: 0x1000_0000 + 259,
        payload: [...Array<number>(476 - good.length).fill(0xaa), ...good],
        declaredSize: 476 - good.length,
        blockNo: 3,
        numBlocks: 4,
        flags: UF2_FLAGS.extensionTags,
      }),
    ]),
  );
  expect(decoded.metadata).toMatchObject({
    extension_tag_block_count: 4,
    extension_tag_malformed_block_count: 4,
    extension_tags: [{ tag: 0x9f_c7bc, text: "1.0.0", block_count: 3 }],
  });
  expect(decoded.limitations).toEqual([
    expect.stringMatching(/4 of 4.*extension tags.*misaligned.*not decoded/iu),
  ]);
});

it("lists a bounded number of distinct tags and counts the rest", () => {
  const blocks = Array.from({ length: 34 }, (_, blockNo) =>
    taggedBlock(
      [1, 2, 3, 4],
      [...tag(0x12_3456, [blockNo]), ...END_OF_TAGS],
      blockNo,
      34,
    ),
  );
  const decoded = image(uf2File(blocks));
  expect(decoded.metadata.extension_tags).toHaveLength(UF2_MAX_EXTENSION_TAGS);
  expect(decoded.metadata.extension_tags_omitted).toBe(2);
  expect(decoded.limitations).toEqual([
    expect.stringMatching(/2 further distinct extension tag value/iu),
  ]);
});

it("accepts boundary blocks beside the invalid ones", () => {
  const decoded = image(
    uf2File([
      // A full 476-byte payload ends exactly at the top of the address space.
      uf2Block({
        address: 0xffff_ffff - 475,
        payload: patternBytes(476),
        blockNo: 0,
        numBlocks: 3,
        familyId: RP2040_FAMILY,
      }),
      // A main-flash block may carry no payload.
      uf2Block({
        address: 0x1000_0000,
        payload: [],
        blockNo: 1,
        numBlocks: 3,
        familyId: RP2040_FAMILY,
      }),
      // Blocks without a familyID form their own address space.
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
  // Runs are not capped: blocks in reverse order still merge into one region.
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
