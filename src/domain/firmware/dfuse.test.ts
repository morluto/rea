import { createHash } from "node:crypto";

import { expect, it } from "vitest";

import { recognizeBoundedArtifactFormat } from "../artifactFormatRecognition.js";

import {
  DFUSE_MAX_FILE_BYTES,
  createDfuSeDecoder,
  isDfuSeFile,
  isTruncatedDfuSe,
  type DfuSeImage,
} from "./dfuse.js";
import { dfuseFile, type DfuSeFixture } from "./dfuse.fixture.js";

const singleTarget = (
  target: DfuSeFixture["targets"][number],
): DfuSeFixture => ({ targets: [target] });

const decode = (bytes: Uint8Array, chunkSize = 64) => {
  const decoder = createDfuSeDecoder(bytes.length);
  if (!decoder.ok) throw new Error(decoder.error.message);
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const written = decoder.value.write(
      bytes.subarray(offset, offset + chunkSize),
    );
    if (!written.ok) return written;
  }
  return decoder.value.finish();
};

const image = (bytes: Uint8Array): DfuSeImage => {
  const decoded = decode(bytes);
  if (!decoded.ok) throw new Error(decoded.error.message);
  return decoded.value;
};

const recognized = (bytes: Uint8Array): boolean =>
  isDfuSeFile(bytes.subarray(0, 4096), bytes.subarray(-16), bytes.length);

const elementFacts = ({ elements }: DfuSeImage) =>
  elements.map(({ bytes, ...facts }) => ({ ...facts, length: bytes.length }));

const DFUSE_PACK_EQUIVALENT: DfuSeFixture = {
  targets: [
    {
      alternateSetting: 0,
      name: "ST...",
      elements: [{ address: 0x0800_0000, data: [...Array(16).keys()] }],
    },
  ],
  deviceVersion: 0,
};

it("decodes files packed with and without the suffix in DFUImageSize", () => {
  const packed = dfuseFile({
    ...DFUSE_PACK_EQUIVALENT,
    imageSizeIncludesSuffix: true,
  });
  expect(createHash("sha256").update(packed).digest("hex")).toBe(
    "4d9f8c231291504484745f0b0586031c8f804d141e964cb33a9b82965f8a69d0",
  );
  expect(image(packed).metadata).toMatchObject({
    image_size: 325,
    suffix_crc: 0x2c4c_4f44,
    computed_crc: 0x2c4c_4f44,
  });
  const bytes = dfuseFile(DFUSE_PACK_EQUIVALENT);
  expect(bytes.length).toBe(325);
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(
    "65ad96452f1f82cc8b44d30dfe94f268f4fd230a32b30a8826a639b269f7034d",
  );
  const decoded = image(bytes);
  expect(decoded.metadata).toEqual({
    kind: "dfuse",
    image_size: 309,
    target_count: 1,
    element_count: 1,
    empty_element_count: 0,
    overlapping_element_count: 0,
    data_bytes: 16,
    device_version: 0,
    product_id: 0xdf11,
    vendor_id: 0x0483,
    suffix_crc: 0x7a37_11da,
    computed_crc: 0x7a37_11da,
  });
  expect(elementFacts(decoded)).toEqual([
    {
      targetIndex: 0,
      alternateSetting: 0,
      targetName: "ST...",
      elementIndex: 0,
      address: 0x0800_0000,
      dataOffset: 293,
      length: 16,
    },
  ]);
  expect(decoded.limitations).toEqual([]);
});

it("counts all overlapping elements within each alternate setting and bounds the preview", () => {
  const decoded = image(
    dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          elements: [
            { address: 0x0800_0000, data: [1, 2, 3, 4] },
            { address: 0x0800_0002, data: [3, 4] },
          ],
        },
        {
          alternateSetting: 1,
          elements: [{ address: 0x0800_0000, data: [9] }],
        },
        {
          alternateSetting: 0,
          elements: [
            { address: 0x0800_0003, data: [4, 5] },
            ...[6, 7, 8, 9].map((byte) => ({
              address: 0x0800_0004,
              data: [byte],
            })),
          ],
        },
      ],
    }),
  );
  expect(decoded.metadata.overlapping_element_count).toBe(6);
  expect(decoded.elements.map(({ bytes }) => [...bytes])).toEqual([
    [1, 2, 3, 4],
    [3, 4],
    [9],
    [4, 5],
    [6],
    [7],
    [8],
    [9],
  ]);
  expect(decoded.limitations).toHaveLength(1);
  const limitation = decoded.limitations.join("");
  expect(limitation).toContain("and 2 more");
  expect(limitation).toContain(
    "overlaps target 0 element 0 (0x08000000-0x08000003)",
  );
  const preview = /[:;] (target \d+ element \d+ \(0x[a-f\d]+-0x[a-f\d]+\))/gu;
  expect(
    [...limitation.matchAll(preview)].map(([, element]) => element),
  ).toEqual([
    "target 0 element 1 (0x08000002-0x08000003)",
    "target 2 element 0 (0x08000003-0x08000004)",
    "target 2 element 1 (0x08000004-0x08000004)",
    "target 2 element 2 (0x08000004-0x08000004)",
  ]);
});

it("accepts boundary declarations beside the malformed ones", () => {
  expect(image(dfuseFile({ targets: [] })).metadata).toMatchObject({
    image_size: 11,
    target_count: 0,
    element_count: 0,
  });
  const name = Uint8Array.from({ length: 255 }, () => 0x41);
  const decoded = image(
    dfuseFile({
      targets: [
        {
          alternateSetting: 4,
          name,
          elements: [
            { address: 0xffff_fffe, data: [1, 2] },
            { address: 0x2000_0000, data: [] },
          ],
        },
        { alternateSetting: 5, elements: [] },
        {
          alternateSetting: 6,
          name: Uint8Array.from([0x4f, 0xe9, 0, 0x58]),
          elements: [{ address: 0x0800_0000, data: [0xaa, 0x55] }],
        },
        {
          alternateSetting: 7,
          elements: [{ address: 0x0800_0000, data: [0xcc] }],
        },
      ],
    }),
  );
  expect(
    decoded.elements.map(({ alternateSetting, targetName, address, bytes }) => [
      alternateSetting,
      targetName,
      address,
      [...bytes],
    ]),
  ).toEqual([
    [4, "A".repeat(255), 0xffff_fffe, [1, 2]],
    [6, "Oé", 0x0800_0000, [0xaa, 0x55]],
    [7, null, 0x0800_0000, [0xcc]],
  ]);
  expect(decoded.metadata).toMatchObject({
    target_count: 4,
    element_count: 4,
    empty_element_count: 1,
    overlapping_element_count: 0,
    data_bytes: 5,
  });
  expect(decoded.limitations).toHaveLength(2);
  expect(decoded.limitations[1]).toContain("file offset 591");
  const limitation = decoded.limitations[0];
  expect(limitation).toMatch(/no entry/iu);
  expect(limitation).toMatch(
    /target 0 element 1[^;]*0x20000000[^;]*alternate setting 4/iu,
  );
  expect(limitation).toMatch(
    /target 1[^;]*alternate setting 5[^;]*no elements/iu,
  );
});

it("marks nonzero bytes inside an unnamed target name field as incomplete with their file offset", () => {
  const bytes = Buffer.from(
    dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          elements: [{ address: 0x0800_0000, data: [0x11, 0x22] }],
        },
      ],
    }),
  );
  const clean = image(bytes);
  expect(clean.complete).toBe(true);
  expect(clean.limitations).toEqual([]);
  expect(clean.elements.map(({ targetName }) => targetName)).toEqual([null]);

  const dirtyAtStart = Buffer.from(bytes);
  dirtyAtStart[22] = 0x41;
  const decodedStart = image(dirtyAtStart);
  expect(decodedStart.complete).toBe(false);
  expect(decodedStart.elements.map(({ targetName }) => targetName)).toEqual([
    null,
  ]);
  expect(decodedStart.limitations).toEqual([
    "Nonzero data in an unnamed DfuSe target name field starts at file offset 22.",
  ]);

  const dirtyMidField = Buffer.from(bytes);
  dirtyMidField[27] = 0x42;
  const decodedMid = image(dirtyMidField);
  expect(decodedMid.complete).toBe(false);
  expect(decodedMid.limitations).toEqual([
    "Nonzero data in an unnamed DfuSe target name field starts at file offset 27.",
  ]);
});

it("reports nonzero reserved bytes in a target prefix instead of reading them as the named flag", () => {
  const bytes = Buffer.from(
    dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          elements: [{ address: 0x0800_0000, data: [0x11, 0x22] }],
        },
      ],
    }),
  );
  const dirty = Buffer.from(bytes);
  dirty[20] = 0x41;
  const decoded = image(dirty);
  expect(decoded.complete).toBe(false);
  expect(decoded.elements.map(({ targetName }) => targetName)).toEqual([null]);
  expect(decoded.limitations).toEqual([
    "Nonzero reserved bytes in a DfuSe target prefix start at file offset 20.",
  ]);

  const named = Buffer.from(
    dfuseFile({
      targets: [
        {
          alternateSetting: 0,
          name: "ST...",
          elements: [{ address: 0x0800_0000, data: [0x11, 0x22] }],
        },
      ],
    }),
  );
  named[19] = 0x42;
  const decodedNamed = image(named);
  expect(decodedNamed.complete).toBe(false);
  expect(decodedNamed.elements.map(({ targetName }) => targetName)).toEqual([
    "ST...",
  ]);
  expect(decodedNamed.limitations).toEqual([
    "Nonzero reserved bytes in a DfuSe target prefix start at file offset 19.",
  ]);
});

it("recognizes a file only by the DfuSe prefix together with the DFU suffix", () => {
  const bytes = dfuseFile(DFUSE_PACK_EQUIVALENT);
  expect(recognized(bytes)).toBe(true);
  const changed = (offset: number, value: number): Buffer => {
    const copy = Buffer.from(bytes);
    copy[offset] = value;
    return copy;
  };
  expect(recognized(changed(5, 2))).toBe(false);
  expect(recognized(changed(0, 0x64))).toBe(false);
  expect(recognized(changed(bytes.length - 10, 0x00))).toBe(false);
  expect(recognized(changed(bytes.length - 8, 0x58))).toBe(false);
  expect(recognized(changed(bytes.length - 5, 15))).toBe(false);
  expect(recognized(bytes.subarray(0, bytes.length - 1))).toBe(false);
  expect(recognized(dfuseFile({ ...DFUSE_PACK_EQUIVALENT, crc: 1 }))).toBe(
    true,
  );
});

it.each([
  [
    "a target without its signature",
    singleTarget({ alternateSetting: 0, signature: "Tarxet", elements: [] }),
    'byte offset 11: target 0 does not begin with the "Target" signature',
  ],
  [
    "an element larger than its target",
    singleTarget({
      alternateSetting: 0,
      elements: [{ address: 0, data: [1, 2], declaredSize: 3 }],
    }),
    "byte offset 289: target 0 element 0 declares 3 bytes, but its target ends at byte 295",
  ],
  [
    "a target larger than the image",
    singleTarget({
      alternateSetting: 0,
      declaredSize: 100,
      elements: [{ address: 0, data: [1] }],
    }),
    "byte offset 277: target 0 declares 100 bytes, but the image ends at byte 294",
  ],
  [
    "fewer elements than the target size",
    singleTarget({
      alternateSetting: 0,
      declaredElements: 0,
      elements: [{ address: 0, data: [1] }],
    }),
    "byte offset 285: target 0 declares 9 bytes, but its 0 element(s) end 9 bytes earlier",
  ],
  [
    "an image size that matches neither packer convention",
    { targets: [], imageSize: 12 },
    "byte offset 6: DFUImageSize declares 12 bytes, but the DFU suffix begins at byte 11 and the file holds 27 bytes; the suffix CRC matches the file",
  ],
  [
    "a larger image size contradicted by a complete suffix",
    { targets: [], imageSize: 64 },
    "byte offset 6: DFUImageSize declares 64 bytes, but the DFU suffix begins at byte 11 and the file holds 27 bytes; the suffix CRC matches the file",
  ],
  [
    "bytes between the last target and the suffix",
    { targets: [], gap: Uint8Array.from([0]) },
    "byte offset 11: 0 target(s) end at byte 11, but the DFU suffix begins at byte 12",
  ],
  [
    "more targets than the image holds",
    { targets: [], declaredTargets: 1 },
    "byte offset 11: target 0 prefix needs 274 bytes, but the image ends at byte 11",
  ],
  [
    "more elements than the target holds",
    singleTarget({
      alternateSetting: 0,
      declaredElements: 2,
      elements: [{ address: 0, data: [1] }],
    }),
    "byte offset 294: target 0 element 1 header lies beyond the target's end at byte 294",
  ],
  [
    "an element that wraps the address space",
    singleTarget({
      alternateSetting: 0,
      elements: [{ address: 0xffff_ffff, data: [1, 2] }],
    }),
    "byte offset 285: target 0 element 0 at 0xffffffff with 2 bytes wraps past 0xffffffff",
  ],
] as const)("refuses %s with its byte offset", (_name, fixture, message) => {
  expect(decode(dfuseFile(fixture))).toEqual({
    ok: false,
    error: { kind: "malformed", message },
  });
});

it("recognizes a file cut inside the DfuSe prefix as truncated", () => {
  for (const text of ["D", "Df", "Dfu", "DfuS"]) {
    const bytes = Buffer.from(text, "latin1");
    expect(isTruncatedDfuSe(bytes, bytes.length)).toBe(true);
    expect(decode(bytes)).toMatchObject({
      ok: false,
      error: { kind: "truncated" },
    });
  }
  for (const text of ["Df", "Dfu", "DfuS"]) {
    const bytes = Buffer.from(text, "latin1");
    expect(
      recognizeBoundedArtifactFormat({
        prefix: bytes,
        fileSize: bytes.length,
        xmlPlistSignature: false,
      }),
    ).toBe("dfuse");
  }
  const wrong = Buffer.from("Dfx", "latin1");
  expect(isTruncatedDfuSe(wrong, wrong.length)).toBe(false);
  expect(
    recognizeBoundedArtifactFormat({
      prefix: wrong,
      fileSize: wrong.length,
      xmlPlistSignature: false,
    }),
  ).toBeUndefined();
  expect(decode(wrong)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("reports a cut after the prefix whose declared extent exceeds the file as truncated", () => {
  const full = dfuseFile(
    singleTarget({
      alternateSetting: 0,
      elements: [{ address: 0x0800_0000, data: [1, 2, 3, 4] }],
    }),
  );
  for (const availableBytes of [27, 30, full.length - 17]) {
    expect(decode(full.subarray(0, availableBytes))).toMatchObject({
      ok: false,
      error: {
        kind: "truncated",
        extent: {
          availableBytes,
          requiredBytes: full.readUInt32LE(6),
        },
      },
    });
  }
  const withoutSuffix = full.subarray(0, full.readUInt32LE(6));
  expect(decode(withoutSuffix)).toMatchObject({
    ok: false,
    error: { kind: "malformed" },
  });
});

it("refuses files above the fixed ceiling and more elements than retained", () => {
  expect(createDfuSeDecoder(DFUSE_MAX_FILE_BYTES + 1)).toMatchObject({
    ok: false,
    error: { kind: "limit", boundary: "file-size" },
  });
  const elements = (count: number, data: readonly number[]) =>
    Array.from({ length: count }, (_, index) => ({
      address: index * 2,
      data,
    }));
  const accepted = decode(
    dfuseFile({
      targets: [{ alternateSetting: 0, elements: elements(65_536, [1]) }],
    }),
    1 << 20,
  );
  if (!accepted.ok) throw new Error(accepted.error.message);
  expect(accepted.value.elements).toHaveLength(65_536);
  expect(
    decode(
      dfuseFile({
        targets: [{ alternateSetting: 0, elements: elements(65_537, [1]) }],
      }),
      1 << 20,
    ),
  ).toMatchObject({
    ok: false,
    error: { kind: "limit", boundary: "capacity" },
  });
});

it("counts empty elements past the entry cap and names only the first four", () => {
  const empty = Array.from({ length: 65_537 }, (_, index) => ({
    address: index * 2,
    data: [],
  }));
  const decoded = decode(
    dfuseFile({
      targets: [
        { alternateSetting: 0, elements: empty },
        { alternateSetting: 1, elements: [] },
      ],
    }),
    1 << 20,
  );
  if (!decoded.ok) throw new Error(decoded.error.message);
  expect(decoded.value.elements).toEqual([]);
  expect(decoded.value.metadata).toMatchObject({
    element_count: 65_537,
    empty_element_count: 65_537,
    data_bytes: 0,
  });
  expect(decoded.value.limitations).toHaveLength(1);
  const limitation = decoded.value.limitations[0];
  expect(limitation).toMatch(/no entry/iu);
  for (const [index, address] of [
    [0, "0x00000000"],
    [1, "0x00000002"],
    [2, "0x00000004"],
    [3, "0x00000006"],
  ] as const)
    expect(limitation).toMatch(
      new RegExp(`element ${index}[^;]*${address}`, "iu"),
    );
  expect(limitation).toContain("65534 more");
});
