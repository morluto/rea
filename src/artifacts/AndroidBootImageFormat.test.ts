import { expect, it } from "vitest";

import {
  appendAvbFooter,
  buildBootImage,
  buildVendorBootImage,
  osVersionRaw,
  truncateImage,
} from "../../tests/fixtures/androidBootImage.js";
import {
  compressionFromPrefix,
  inspectAvbFooter,
  parseAndroidBootHeader,
  parseVendorRamdiskTable,
} from "./AndroidBootImageFormat.js";

const parsed = (bytes: Buffer, fileSize = bytes.length) => {
  const result = parseAndroidBootHeader(bytes.subarray(0, 4096), fileSize);
  if (!result.ok)
    throw new Error(result.error.message, { cause: result.error });
  return result.value;
};

const failed = (bytes: Buffer, fileSize = bytes.length) => {
  const result = parseAndroidBootHeader(bytes.subarray(0, 4096), fileSize);
  if (result.ok) throw new Error("Expected the header to be refused");
  return result.error;
};

it("names recognized compression from a component prefix", () => {
  expect(compressionFromPrefix(Buffer.from([0x1f, 0x8b]))).toBe("gzip");
  expect(compressionFromPrefix(Buffer.from([0x04, 0x22, 0x4d, 0x18]))).toBe(
    "lz4",
  );
  expect(compressionFromPrefix(Buffer.from([0x02, 0x21, 0x4c, 0x18]))).toBe(
    "lz4",
  );
  expect(compressionFromPrefix(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))).toBe(
    "zstd",
  );
  expect(compressionFromPrefix(Buffer.from("plain"))).toBeNull();
});

it("decodes a v0 command line, OS version, and page-aligned kernel", () => {
  const kernel = Buffer.from("kernel");
  const image = buildBootImage({
    version: 0,
    kernel,
    osVersion: osVersionRaw(13, 0, 0, 2024, 11),
    name: "board",
  });
  expect(image.subarray(2048, 2048 + kernel.length).equals(kernel)).toBe(true);
  const facts = parsed(image);
  expect(facts).toMatchObject({
    imageKind: "boot",
    magic: "ANDROID!",
    headerVersion: 0,
    pageSize: 2048,
    headerSize: 1632,
    osVersionRaw: 436_208_011,
    osVersion: "13.0.0",
    securityPatchLevel: "2024-11",
    name: "board",
    commandLine: "console=tty0 androidboot.hardware=test",
    kernelSize: kernel.length,
    secondSize: 0,
    recoveryDtboSize: null,
    signatureSize: null,
    headerOccupied: 2048,
  });
  expect(facts.components.map((item) => item.path)).toEqual([
    "kernel",
    "ramdisk",
  ]);
  expect(facts.components[0]).toMatchObject({
    offset: 2048,
    size: kernel.length,
    loadAddress: 0x8000_8000,
  });
  expect(facts.limitations).toEqual([
    "Command line, board name, and vendor ramdisk names are target-derived and untrusted.",
    "ANDROID! covers boot, init_boot, and recovery images; the header does not record which role the file had.",
  ]);
});

it("keeps a split UTF-8 name as hex and a non-calendar patch month as raw", () => {
  const image = buildBootImage({
    version: 0,
    name: "测".repeat(6),
    osVersion: osVersionRaw(13, 0, 0, 2024, 13),
  });
  const facts = parsed(image);
  expect(facts.name).toBeNull();
  expect(facts.nameBytesHex).toBe(image.subarray(48, 64).toString("hex"));
  expect(facts.osVersion).toBe("13.0.0");
  expect(facts.securityPatchLevel).toBeNull();
  expect(facts.limitations.join(" ")).toContain("security patch month 13");
});

it("places a v2 DTB after the recovery DTBO and rejects an overlapping offset", () => {
  const dtb = Buffer.from("dtb-bytes");
  const recovery = Buffer.from("dtbo");
  const image = buildBootImage({
    version: 2,
    kernel: Buffer.from("kernel"),
    ramdisk: Buffer.alloc(0),
    recoveryDtbo: recovery,
    dtb,
  });
  expect(image.subarray(2048, 2054).equals(Buffer.from("kernel"))).toBe(true);
  const facts = parsed(image);
  const dtbo = facts.components.find((item) => item.role === "recovery-dtbo");
  const dtbPlan = facts.components.find((item) => item.role === "dtb");
  expect(dtbo).toMatchObject({ path: "recovery_dtbo", offset: 4096 });
  expect(dtbPlan).toMatchObject({
    path: "dtb",
    offset: 6144,
    size: dtb.length,
    loadAddress: 0x8200_0000,
  });
  expect(image.subarray(6144, 6144 + dtb.length).equals(dtb)).toBe(true);
  const overlap = buildBootImage({
    version: 2,
    recoveryDtbo: recovery,
    recoveryDtboOffset: 2048,
    dtb,
  });
  expect(failed(overlap).message).toContain(
    "recovery_dtbo overlaps an earlier component",
  );
});

it("rejects an unsupported version, a bad page size, and a truncated image", () => {
  const version = buildBootImage({ version: 0 });
  version.writeUInt32LE(5, 40);
  expect(failed(version)).toMatchObject({
    kind: "unsupported",
    failure: {
      format: "android-boot-image",
      field: "header_version",
      offset: 40,
    },
    message: "header version 5 is unsupported",
  });
  const page = buildBootImage({ version: 0 });
  page.writeUInt32LE(1024, 36);
  expect(failed(page)).toMatchObject({
    kind: "malformed",
    message: expect.stringContaining("page size 1024"),
  });
  const vendor = buildVendorBootImage({ version: 4 });
  vendor.writeUInt32LE(5, 8);
  expect(failed(vendor)).toMatchObject({
    kind: "unsupported",
    failure: {
      format: "android-boot-image",
      field: "header_version",
      offset: 8,
    },
  });
  expect(failed(Buffer.from("ANDROID!"))).toMatchObject({ kind: "truncated" });
  expect(failed(truncateImage(buildBootImage({ version: 0 })))).toMatchObject({
    kind: "truncated",
    failure: { format: "android-boot-image" },
  });
});

it("accepts an image that ends at its last declared byte", () => {
  const cases = [
    { image: buildBootImage({ version: 0 }), end: 2 * 2048 + 7 },
    {
      image: buildBootImage({
        version: 2,
        recoveryDtbo: Buffer.from("dtbo"),
        dtb: Buffer.from("dtb"),
      }),
      end: 4 * 2048 + 3,
    },
    {
      image: buildBootImage({
        version: 4,
        signature: Buffer.from("signature"),
      }),
      end: 3 * 4096 + 9,
    },
    {
      image: buildVendorBootImage({
        version: 3,
        ramdisk: Buffer.from("vendor-ramdisk"),
        dtb: Buffer.from("dtb"),
      }),
      end: 2 * 4096 + 3,
    },
    {
      image: buildVendorBootImage({
        version: 4,
        ramdisks: [{ name: "one", type: 1, bytes: Buffer.from("aaa") }],
        bootconfig: Buffer.from("androidboot.hardware=test\n"),
      }),
      end: 3 * 4096 + 26,
    },
    {
      image: buildVendorBootImage({
        version: 4,
        ramdisks: [{ name: "one", type: 1, bytes: Buffer.from("aaa") }],
      }),
      end: 2 * 4096 + 108,
    },
  ];
  for (const { image, end } of cases) {
    expect(image.subarray(end).every((byte) => byte === 0)).toBe(true);
    const padded = parsed(image);
    expect(padded).toMatchObject({ dataEnd: end, imageEnd: image.length });
    expect(parsed(image.subarray(0, end))).toEqual(padded);
    expect(failed(image.subarray(0, end - 1))).toMatchObject({
      kind: "truncated",
      message: `image is truncated: components end at byte ${String(end)} but the file is ${String(end - 1)} bytes`,
    });
  }
});

it.each([
  { version: 1, page: 2048 },
  { version: 2, page: 2048 },
  { version: 3, page: 4096 },
  { version: 4, page: 4096 },
] as const)(
  "rejects a v$version boot header that cannot fit its first page",
  ({ version, page }) => {
    const valid = buildBootImage({ version, headerSize: page });
    expect(parsed(valid).headerSize).toBe(page);
    const impossible = buildBootImage({ version, headerSize: 1024 * 1024 + 1 });
    expect(failed(impossible)).toMatchObject({
      kind: "malformed",
      message: expect.stringContaining(`through ${page}`),
    });
  },
);

it("distinguishes an oversized vendor header from a truncated one", () => {
  const headerSize = 1024 * 1024 + 1;
  const image = buildVendorBootImage({ version: 4, headerSize });
  expect(failed(image.subarray(0, headerSize))).toMatchObject({
    kind: "limit",
    failure: {
      limit: { name: "Android boot image header_size", maximum: 1024 * 1024 },
    },
  });
  expect(failed(image.subarray(0, headerSize - 1))).toMatchObject({
    kind: "truncated",
    failure: {
      offset: 0,
      field: "header",
      extent: { availableBytes: headerSize - 1, requiredBytes: headerSize },
    },
  });
});

it.each([
  [8, 44],
  [44, 1632],
  [100, 1632],
  [1631, 1632],
])(
  "reports a %i-byte v0 boot header as truncated with its byte extent",
  (availableBytes, requiredBytes) => {
    const image = buildBootImage({ version: 0 });
    expect(failed(image.subarray(0, availableBytes))).toMatchObject({
      kind: "truncated",
      failure: {
        format: "android-boot-image",
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes },
      },
    });
  },
);

it.each([
  { version: 3 as const, required: 1580 },
  { version: 4 as const, required: 1584 },
])(
  "reports a short v$version boot header with its byte extent",
  ({ version, required }) => {
    const image = buildBootImage({ version });
    for (const availableBytes of [44, required - 1])
      expect(failed(image.subarray(0, availableBytes))).toMatchObject({
        kind: "truncated",
        failure: {
          format: "android-boot-image",
          offset: 0,
          field: "header",
          extent: { availableBytes, requiredBytes: required },
        },
      });
  },
);

it("reports a short vendor_boot header with its byte extent", () => {
  const image = buildVendorBootImage({ version: 4 });
  for (const [availableBytes, requiredBytes] of [
    [12, 2128],
    [2100, 2128],
  ] as const)
    expect(failed(image.subarray(0, availableBytes))).toMatchObject({
      kind: "truncated",
      failure: {
        format: "android-boot-image",
        offset: 0,
        field: "header",
        extent: { availableBytes, requiredBytes },
      },
    });
});

it.each([
  { version: 0 as const, page: 2048, componentStart: 2048 },
  { version: 3 as const, page: 4096, componentStart: 4096 },
  { version: 4 as const, page: 4096, componentStart: 4096 },
])(
  "reports a v$version image cut inside its components with the component byte extent",
  ({ version, page, componentStart }) => {
    const image = buildBootImage({
      version,
      kernel: Buffer.alloc(3000, 1),
      ramdisk: Buffer.alloc(3000, 2),
    });
    const dataEnd = page + 4096 + 3000;
    const cut = dataEnd - 100;
    expect(failed(image.subarray(0, cut))).toMatchObject({
      kind: "truncated",
      failure: {
        format: "android-boot-image",
        offset: componentStart,
        field: "components",
        extent: {
          availableBytes: cut - componentStart,
          requiredBytes: dataEnd - componentStart,
        },
      },
    });
  },
);

it("aligns a kernel larger than 2^31 without allocating the image", () => {
  const header = Buffer.alloc(1632);
  header.write("ANDROID!", 0, "ascii");
  header.writeUInt32LE(0x8000_0001, 8);
  header.writeUInt32LE(2048, 36);
  const result = parseAndroidBootHeader(header, Number.MAX_SAFE_INTEGER);
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.components).toEqual([
    expect.objectContaining({
      role: "kernel",
      path: "kernel",
      offset: 2048,
      size: 0x8000_0001,
    }),
  ]);
  expect(result.value.imageEnd).toBe(0x8000_1000);
});

it("decodes a legacy command line whose UTF-8 character straddles the 512-byte split", () => {
  const image = buildBootImage({ version: 0, cmdline: "", extraCmdline: "" });
  const joined = Buffer.from(`${"a".repeat(511)}\u00e9 quiet`, "utf8");
  joined.copy(image, 64, 0, 512);
  joined.copy(image, 608, 512);
  const facts = parsed(image);
  expect(facts.cmdline).toBeNull();
  expect(facts.extraCmdline).toBeNull();
  expect(facts.cmdlineBytesHex).toBe(joined.subarray(0, 512).toString("hex"));
  expect(facts.commandLine).toBe(`${"a".repeat(511)}\u00e9 quiet`);
});

it("keeps a legacy command line null when the joined bytes are invalid UTF-8", () => {
  const image = buildBootImage({ version: 0, cmdline: "", extraCmdline: "" });
  Buffer.from("a".repeat(511), "utf8").copy(image, 64);
  image[575] = 0xc3;
  image[608] = 0x41;
  expect(parsed(image).commandLine).toBeNull();
});

it("decodes v3 and v4 boot images with a fixed 4096-byte page", () => {
  const kernel = Buffer.from("kern");
  const v3 = parsed(
    buildBootImage({
      version: 3,
      kernel,
      ramdisk: Buffer.from([0x1f, 0x8b, 1]),
      cmdline: "console=tty0",
    }),
  );
  expect(v3).toMatchObject({
    headerVersion: 3,
    pageSize: 4096,
    headerSize: 1580,
    name: null,
    kernelAddr: null,
    extraCmdline: null,
    headerDigestHex: null,
    signatureSize: null,
    commandLine: "console=tty0",
  });
  expect(v3.components.map((item) => item.offset)).toEqual([4096, 8192]);
  expect(v3.cmdlineBytesHex).toHaveLength(3072);
  const signature = Buffer.from("sig");
  const v4 = parsed(
    buildBootImage({
      version: 4,
      kernel,
      ramdisk: Buffer.alloc(0),
      signature,
    }),
  );
  expect(v4.signatureSize).toBe(signature.length);
  expect(v4.components.map((item) => item.role)).toEqual([
    "kernel",
    "signature",
  ]);
  expect(v4.components[1]).toMatchObject({ offset: 8192, path: "signature" });
});

it("splits a v4 vendor ramdisk table and a v3 section", () => {
  const first = Buffer.from("aaa");
  const second = Buffer.from("bbbbb");
  const dtb = Buffer.from("dtb");
  const bootconfig = Buffer.from("androidboot.serialno=abc\n");
  const boardId = Buffer.alloc(64, 0x11);
  boardId.writeUInt32LE(0x11223344, 0);
  const longName = "platform-ramdisk-name-exceeds-32b";
  const storedName = longName.slice(0, 32);
  const image = buildVendorBootImage({
    version: 4,
    ramdisks: [
      { name: longName, type: 1, bytes: first, boardId },
      { name: "platform", type: 2, bytes: second },
    ],
    dtb,
    bootconfig,
  });
  expect(image.subarray(4096, 4099).equals(first)).toBe(true);
  const facts = parsed(image);
  expect(facts).toMatchObject({
    imageKind: "vendor-boot",
    magic: "VNDRBOOT",
    headerVersion: 4,
    pageSize: 4096,
    osVersion: null,
    vendorRamdiskSize: 8,
    vendorRamdiskTableEntryCount: 2,
    vendorRamdiskTableEntrySize: 108,
    bootconfigSize: bootconfig.length,
  });
  expect(facts.cmdlineBytesHex).toHaveLength(4096);
  expect(facts.tableRange).toEqual({ offset: 12288, size: 216 });
  const table = facts.tableRange;
  const section = facts.vendorRamdiskSection;
  if (table === null || section === null) throw new Error("missing table");
  expect(
    image.subarray(table.offset + 12, table.offset + 44).toString("utf8"),
  ).toBe(storedName);
  expect(
    image.subarray(table.offset + 44, table.offset + 108).equals(boardId),
  ).toBe(true);
  const rows = parseVendorRamdiskTable(
    image.subarray(table.offset, table.offset + table.size),
    {
      entryCount: 2,
      entrySize: 108,
      sectionOffset: section.offset,
      sectionSize: section.size,
    },
  );
  expect(rows.ok, JSON.stringify(rows)).toBe(true);
  if (!rows.ok) return;
  expect(rows.value.components.map((item) => item.path)).toEqual([
    `vendor_ramdisk/${storedName}`,
    "vendor_ramdisk/platform",
  ]);
  expect(rows.value.components[0]?.nameBytesHex).toHaveLength(64);
  expect(rows.value.components[0]?.boardIdHex).toBe(boardId.toString("hex"));
  expect(rows.value.components[0]).toMatchObject({
    ramdiskType: 1,
    ramdiskTypeName: "platform",
    offset: 4096,
    size: first.length,
  });
  expect(rows.value.components.map((item) => item.loadAddress)).toEqual([
    null,
    null,
  ]);
  const v3 = buildVendorBootImage({
    version: 3,
    pageSize: 2048,
    ramdisk: Buffer.from("ram"),
  });
  expect(v3.subarray(4096, 4099).equals(Buffer.from("ram"))).toBe(true);
  expect(parsed(v3).components).toEqual([
    expect.objectContaining({
      path: "vendor_ramdisk",
      offset: 4096,
      size: 3,
      loadAddress: 0x8100_0000,
    }),
  ]);
});

it("rejects truncated, overlapping, and out-of-range vendor ramdisk rows", () => {
  const image = buildVendorBootImage({
    version: 4,
    ramdisks: [
      { name: "one", type: 1, bytes: Buffer.from("aaa") },
      { name: "two", type: 1, bytes: Buffer.from("bbbbb") },
    ],
  });
  const facts = parsed(image);
  const table = facts.tableRange;
  const section = facts.vendorRamdiskSection;
  const entrySize = facts.vendorRamdiskTableEntrySize;
  if (
    table === null ||
    section === null ||
    entrySize === null ||
    facts.vendorRamdiskTableEntryCount === null
  )
    throw new Error("missing table");
  const input = {
    entryCount: facts.vendorRamdiskTableEntryCount,
    entrySize,
    sectionOffset: section.offset,
    sectionSize: section.size,
  };
  const rows = (source: Buffer) =>
    parseVendorRamdiskTable(
      source.subarray(table.offset, table.offset + table.size),
      input,
    );
  const overlap = Buffer.from(image);
  const shortBytes = image.subarray(
    table.offset,
    table.offset + table.size - 1,
  );
  const short = parseVendorRamdiskTable(shortBytes, {
    ...input,
    tableOffset: table.offset,
  });
  if (short.ok) throw new Error("Expected a truncated ramdisk table");
  expect(short.error).toMatchObject({
    kind: "truncated",
    failure: {
      field: "vendor ramdisk table",
      offset: table.offset,
      extent: { availableBytes: shortBytes.length, requiredBytes: table.size },
    },
  });
  const unlocated = parseVendorRamdiskTable(shortBytes, input);
  if (unlocated.ok) throw new Error("Expected a truncated ramdisk table");
  expect(unlocated.error.failure).not.toHaveProperty("offset");
  overlap.writeUInt32LE(0, table.offset + entrySize + 4);
  const overlapped = rows(overlap);
  expect(overlapped.ok).toBe(false);
  if (overlapped.ok) return;
  expect(overlapped.error.message).toContain("overlaps entry");
  const overrun = Buffer.from(image);
  overrun.writeUInt32LE(100, table.offset + entrySize);
  const overran = rows(overrun);
  expect(overran.ok).toBe(false);
  if (overran.ok) return;
  expect(overran.error.message).toContain("overruns the vendor ramdisk");
  expect(
    failed(
      buildVendorBootImage({
        version: 4,
        entrySize: 107,
        ramdisks: [{ name: "short", bytes: Buffer.from("abcd") }],
      }),
    ).message,
  ).toContain("smaller than the 108-byte");
});

it("checks vendor ramdisk table dimensions before the entry count allowance", () => {
  const image = buildVendorBootImage({ version: 4 });
  image.writeUInt32LE(108, 2112);
  image.writeUInt32LE(4097, 2116);
  expect(failed(image)).toMatchObject({
    kind: "malformed",
    message:
      "vendor ramdisk table size 108 does not equal 4097 entries of 108 bytes",
  });

  image.writeUInt32LE(4097 * 107, 2112);
  image.writeUInt32LE(107, 2120);
  expect(failed(image)).toMatchObject({
    kind: "malformed",
    message:
      "vendor ramdisk table entry size 107 is smaller than the 108-byte v4 entry",
  });
});

it("applies the vendor ramdisk row-width allowance only to file-backed tables", () => {
  const image = buildVendorBootImage({
    version: 4,
    entrySize: 4097,
    ramdisks: [{ name: "wide", bytes: Buffer.from("a") }],
  });
  const end = 2 * 4096 + 4097;
  expect(failed(image.subarray(0, end))).toMatchObject({
    kind: "limit",
    failure: {
      limit: { name: "Android vendor ramdisk table entry size", maximum: 4096 },
    },
  });
  expect(failed(image.subarray(0, end - 1))).toMatchObject({
    kind: "truncated",
    failure: {
      field: "components",
      offset: 4096,
      extent: {
        availableBytes: end - 1 - 4096,
        requiredBytes: end - 4096,
      },
    },
  });
});

const entry = (name: string, size: number, offset: number): Buffer => {
  const row = Buffer.alloc(108);
  row.writeUInt32LE(size, 0);
  row.writeUInt32LE(offset, 4);
  Buffer.from(name, "utf8").copy(row, 12);
  return row;
};

it("names unsafe vendor ramdisk paths and reports an uncovered section", () => {
  const table = Buffer.concat([
    entry("a/b", 4, 0),
    entry(".", 4, 4),
    entry("same", 4, 8),
    entry("same", 4, 12),
  ]);
  const result = parseVendorRamdiskTable(table, {
    entryCount: 4,
    entrySize: 108,
    sectionOffset: 4096,
    sectionSize: 16,
  });
  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.value.components.map((item) => item.path)).toEqual([
    "vendor_ramdisk/ramdisk-0",
    "vendor_ramdisk/ramdisk-1",
    "vendor_ramdisk/same",
    "vendor_ramdisk/same-3",
  ]);
  expect(result.value.unexposedLayoutBytes).toBe(false);
  const uncovered = parsed(
    buildVendorBootImage({
      version: 4,
      section: Buffer.from("uncovered-section"),
    }),
  );
  expect(uncovered.components).toEqual([]);
  expect(uncovered.limitations.join(" ")).toContain(
    "outside the ramdisk table",
  );
  expect(uncovered.unexposedLayoutBytes).toBe(true);
  const wide = Buffer.alloc(208);
  wide.writeUInt32LE(4, 0);
  const wideRows = parseVendorRamdiskTable(wide, {
    entryCount: 1,
    entrySize: 208,
    sectionOffset: 4096,
    sectionSize: 4,
  });
  expect(wideRows.ok, JSON.stringify(wideRows)).toBe(true);
  if (!wideRows.ok) return;
  expect(wideRows.value.limitations.join(" ")).toContain("108-byte");
  expect(wideRows.value.components[0]?.nameBytesHex).toHaveLength(64);
  expect(wideRows.value.components[0]?.boardIdHex).toHaveLength(128);
});

it("omits empty vendor ramdisk fragments instead of rejecting the table", () => {
  const input = {
    entryCount: 3,
    entrySize: 108,
    sectionOffset: 4096,
    sectionSize: 8,
  };
  const result = parseVendorRamdiskTable(
    Buffer.concat([entry("one", 4, 0), entry("gap", 0, 4), entry("two", 4, 4)]),
    input,
  );
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) return;
  expect(result.value.components.map((item) => item.path)).toEqual([
    "vendor_ramdisk/one",
    "vendor_ramdisk/two",
  ]);
  expect(result.value.limitations.join(" ")).toContain(
    "entries 1 declare no bytes",
  );
  const outside = parseVendorRamdiskTable(
    Buffer.concat([entry("one", 4, 0), entry("gap", 0, 9), entry("two", 4, 4)]),
    input,
  );
  expect(outside.ok).toBe(false);
  if (outside.ok) return;
  expect(outside.error.message).toContain("overruns the vendor ramdisk");
});

it("keeps colliding vendor ramdisk names unique", () => {
  const paths = (names: readonly string[]) => {
    const table = Buffer.concat(
      names.map((name, index) => entry(name, 4, index * 4)),
    );
    const result = parseVendorRamdiskTable(table, {
      entryCount: names.length,
      entrySize: 108,
      sectionOffset: 4096,
      sectionSize: names.length * 4,
    });
    if (!result.ok)
      throw new Error(result.error.message, { cause: result.error });
    return result.value.components.map((item) => item.path);
  };
  expect(paths(["x", "x-2", "x"])).toEqual([
    "vendor_ramdisk/x",
    "vendor_ramdisk/x-2",
    "vendor_ramdisk/x-2-2",
  ]);
  expect(paths(["ramdisk-1", ""])).toEqual([
    "vendor_ramdisk/ramdisk-1",
    "vendor_ramdisk/ramdisk-1-1",
  ]);
  expect(paths(["ramdisk-2", "ramdisk-2-2", "a/b"])).toEqual([
    "vendor_ramdisk/ramdisk-2",
    "vendor_ramdisk/ramdisk-2-2",
    "vendor_ramdisk/ramdisk-2-2-2",
  ]);
});

it("records an AVB footer and rejects vbmeta that overlaps a component", () => {
  const image = buildBootImage({
    version: 0,
    kernel: Buffer.alloc(64, 1),
    ramdisk: Buffer.alloc(0),
  });
  const facts = parsed(image);
  const inspectFooter = (fileSize: number, tail: Buffer | null) =>
    inspectAvbFooter({
      fileSize,
      dataEnd: facts.dataEnd,
      imageEnd: facts.imageEnd,
      headerOccupied: facts.headerOccupied,
      components: facts.components,
      tail,
    });
  const happy = appendAvbFooter(image);
  const footer = inspectFooter(happy.length, happy.subarray(happy.length - 64));
  expect(footer).toMatchObject({
    ok: true,
    value: {
      present: true,
      footerSize: 64,
      versionMajor: 1,
      versionMinor: 0,
      originalImageSize: image.length,
      vbmetaOffset: image.length,
      undecodedTrailingBytes: 0,
      reservedNonZero: false,
      limitations: [],
    },
  });
  const reservedDirty = Buffer.from(happy);
  reservedDirty[reservedDirty.length - 28] = 0x5a;
  reservedDirty[reservedDirty.length - 1] = 0x01;
  const dirtyOffset = reservedDirty.length - 28;
  expect(
    inspectFooter(
      reservedDirty.length,
      reservedDirty.subarray(reservedDirty.length - 64),
    ),
  ).toMatchObject({
    ok: true,
    value: {
      present: true,
      reservedNonZero: true,
      limitations: [
        `2 nonzero byte(s) in AVB footer reserved bytes, the first at offset ${String(dirtyOffset)}, were not decoded.`,
      ],
    },
  });
  const bare = inspectFooter(image.length, image.subarray(image.length - 64));
  expect(bare).toMatchObject({
    ok: true,
    value: { present: false, undecodedTrailingBytes: 0, limitations: [] },
  });
  const short = Buffer.concat([image, Buffer.alloc(10)]);
  const shortFooter = inspectFooter(
    short.length,
    short.subarray(short.length - 64),
  );
  expect(shortFooter.ok).toBe(true);
  if (!shortFooter.ok) return;
  expect(shortFooter.value.undecodedTrailingBytes).toBe(10);
  expect(shortFooter.value.limitations[0]).toContain("10 trailing bytes");
  const extra = Buffer.concat([image, Buffer.alloc(128, 0xaa)]);
  const extraFooter = inspectFooter(
    extra.length,
    extra.subarray(extra.length - 64),
  );
  expect(extraFooter.ok).toBe(true);
  if (!extraFooter.ok) return;
  expect(extraFooter.value.undecodedTrailingBytes).toBe(128);
  expect(extraFooter.value.limitations[0]).toContain(
    "128 trailing bytes follow the boot image and were not decoded as an AVB footer.",
  );
  const unpadded = inspectFooter(facts.dataEnd, null);
  expect(unpadded).toMatchObject({
    ok: true,
    value: { present: false, undecodedTrailingBytes: 0, limitations: [] },
  });
  expect(inspectFooter(facts.headerOccupied - 1, null)).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      failure: {
        field: "header",
        offset: 0,
        extent: {
          availableBytes: facts.headerOccupied - 1,
          requiredBytes: facts.headerOccupied,
        },
      },
    },
  });
  const cut = inspectFooter(facts.dataEnd - 1, null);
  expect(cut).toMatchObject({
    ok: false,
    error: {
      kind: "truncated",
      failure: {
        offset: facts.headerOccupied,
        field: "components",
        extent: {
          availableBytes: facts.dataEnd - 1 - facts.headerOccupied,
          requiredBytes: facts.dataEnd - facts.headerOccupied,
        },
      },
    },
  });
  const signed = appendAvbFooter(image.subarray(0, facts.dataEnd), {
    vbmetaOffset: facts.imageEnd,
    originalImageSize: facts.dataEnd,
    partitionSize: 2 * facts.imageEnd,
  });
  expect(
    inspectFooter(signed.length, signed.subarray(signed.length - 64)),
  ).toMatchObject({
    ok: true,
    value: { present: true, originalImageSize: facts.dataEnd },
  });
  const colliding = appendAvbFooter(image, {
    vbmetaOffset: 2048,
    vbmeta: Buffer.alloc(16),
  });
  const collision = inspectFooter(
    colliding.length,
    colliding.subarray(colliding.length - 64),
  );
  expect(collision.ok).toBe(false);
  if (collision.ok) return;
  expect(collision.error.message).toContain(
    "AVB vbmeta overlaps a component at offset 2048",
  );
});

it("refuses an AVB footer with a major version libavb does not support", () => {
  const image = buildBootImage({
    version: 0,
    kernel: Buffer.alloc(64, 1),
    ramdisk: Buffer.alloc(0),
  });
  const facts = parsed(image);
  const footerWithMajor = (major: number, minor = 0) => {
    const bytes = appendAvbFooter(image);
    bytes.writeUInt32BE(major, bytes.length - 60);
    bytes.writeUInt32BE(minor, bytes.length - 56);
    return inspectAvbFooter({
      fileSize: bytes.length,
      dataEnd: facts.dataEnd,
      imageEnd: facts.imageEnd,
      headerOccupied: facts.headerOccupied,
      components: facts.components,
      tail: bytes.subarray(bytes.length - 64),
    });
  };
  expect(footerWithMajor(1, 3)).toMatchObject({
    ok: true,
    value: { present: true, versionMajor: 1, versionMinor: 3 },
  });
  for (const major of [2, 99]) {
    const result = footerWithMajor(major);
    expect(result).toMatchObject({ ok: false, error: { kind: "malformed" } });
    if (result.ok) return;
    expect(result.error.message).toContain(
      `AVB footer version ${major}.0 is not supported`,
    );
  }
});

const headerOnlyBoot = (version: 0 | 1 | 2 | 3 | 4): Buffer =>
  buildBootImage({
    version,
    kernel: Buffer.alloc(0),
    ramdisk: Buffer.alloc(0),
  });

it.each([
  ["boot v0", headerOnlyBoot(0), 1632, 2048],
  ["boot v1", headerOnlyBoot(1), 1648, 2048],
  ["boot v2", headerOnlyBoot(2), 1660, 2048],
  ["boot v3", headerOnlyBoot(3), 1580, 4096],
  ["boot v4", headerOnlyBoot(4), 1584, 4096],
  ["vendor boot v3", buildVendorBootImage({ version: 3 }), 2112, 4096],
  ["vendor boot v4", buildVendorBootImage({ version: 4 }), 2128, 4096],
  [
    "extended vendor boot v4",
    buildVendorBootImage({ version: 4, headerSize: 5089 }),
    5089,
    8192,
  ],
])(
  "requires the complete %s header page even without components",
  (_name, image, headerSize, occupied) => {
    for (const availableBytes of [headerSize, occupied - 1])
      expect(failed(image.subarray(0, availableBytes))).toMatchObject({
        kind: "truncated",
        failure: {
          field: "header",
          offset: 0,
          extent: { availableBytes, requiredBytes: occupied },
        },
      });
    expect(parsed(image.subarray(0, occupied))).toMatchObject({
      dataEnd: occupied,
      imageEnd: occupied,
    });
  },
);

it("reports nonzero reserved bytes in a modern boot header as unexposed", () => {
  for (const version of [3, 4] as const) {
    const clean = parsed(buildBootImage({ version }));
    expect(clean.unexposedLayoutBytes).toBe(false);
    const dirty = Buffer.from(buildBootImage({ version }));
    dirty[24] = 0x5a;
    dirty[39] = 0x01;
    const facts = parsed(dirty);
    expect(facts.unexposedLayoutBytes).toBe(true);
    expect(facts.limitations).toContain(
      `2 nonzero byte(s) in the boot image v${String(version)} header reserved bytes, the first at offset 24, were not decoded.`,
    );
  }
});
