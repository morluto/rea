import { describe, expect, it } from "vitest";

import { rawLoadAtEntry } from "./rawBinary.fixture.js";
import type { BinaryTarget } from "./binaryTargetTypes.js";
import {
  binaryTargetIdentity,
  sameTargetCoordinates,
  sameTargetIdentity,
  targetIdentityKey,
  urlTargetIdentitySchema,
  type FileTargetIdentity,
} from "./targetIdentity.js";

const SHA256 = "a".repeat(64);

describe("target identity key", () => {
  it("does not depend on member order", () => {
    const identity: FileTargetIdentity = {
      kind: "file",
      sha256: SHA256,
      format: "raw-binary",
      architecture: "arm",
      selection: { kind: "entry-point", entry_point: "0x8000000" },
    };
    const reordered: FileTargetIdentity = {
      selection: { entry_point: "0x8000000", kind: "entry-point" },
      architecture: "arm",
      format: "raw-binary",
      sha256: SHA256,
      kind: "file",
    };
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(identity));
    expect(targetIdentityKey(reordered)).toBe(targetIdentityKey(identity));
    expect(targetIdentityKey(identity)).toMatch(/^target_[0-9a-f]{64}$/u);
  });

  it("separates the same bytes under different selections", () => {
    const raw: BinaryTarget = {
      path: "/fixture/image.bin",
      sha256: SHA256,
      kind: "executable",
      format: "raw-binary",
      architecture: "arm",
      availableArchitectures: ["arm"],
      rawLoad: rawLoadAtEntry("0x08000000"),
    };
    const identity = binaryTargetIdentity(raw);
    expect(identity).toEqual({
      kind: "file",
      sha256: SHA256,
      format: "raw-binary",
      architecture: "arm",
      selection: { kind: "entry-point", entry_point: "0x8000000" },
    });
    const moved = binaryTargetIdentity({
      ...raw,
      rawLoad: rawLoadAtEntry("0x9000000"),
    });
    expect(sameTargetIdentity(identity, moved)).toBe(false);

    const flash: BinaryTarget = {
      path: "/fixture/flash.bin",
      sha256: SHA256,
      kind: "archive",
      format: "esp-flash-image",
      espFlash: { selected: true, flashOffset: 0, partitionTableOffset: null },
    };
    const flashIdentity = binaryTargetIdentity(flash);
    expect(flashIdentity.selection).toEqual({
      kind: "esp-flash",
      flash_offset: 0,
      partition_table_offset: null,
    });
    expect(
      sameTargetIdentity(
        flashIdentity,
        binaryTargetIdentity({
          ...flash,
          espFlash: { ...flash.espFlash, flashOffset: 0x1000 },
        }),
      ),
    ).toBe(false);
    expect(
      sameTargetIdentity(
        flashIdentity,
        binaryTargetIdentity({ ...flash, path: "/elsewhere" }),
      ),
    ).toBe(true);
  });

  it("separates the slices of one universal Mach-O container", () => {
    const universal: BinaryTarget = {
      path: "/fixture/universal",
      sha256: SHA256,
      kind: "executable",
      format: "mach-o-universal",
      architecture: "arm64",
      availableArchitectures: ["x86_64", "arm64"],
      universalSlice: { offset: 0x8000, size: 0x4000 },
      universalSlices: [
        { offset: 0x4000, size: 0x2000, cpuType: 0x0100_0007, cpuSubtype: 3 },
        { offset: 0x8000, size: 0x4000, cpuType: 0x0100_000c, cpuSubtype: 0 },
      ],
    };
    const arm64 = binaryTargetIdentity(universal);
    expect(arm64.selection).toEqual({
      kind: "universal-slice",
      offset: 0x8000,
      size: 0x4000,
      cpu_type: 0x0100_000c,
      cpu_subtype: 0,
    });
    const x86 = binaryTargetIdentity({
      ...universal,
      architecture: "x86_64",
      universalSlice: { offset: 0x4000, size: 0x2000 },
    });
    expect(sameTargetIdentity(arm64, x86)).toBe(false);
    const { universalSlices: _slices, ...unadmitted } = universal;
    expect(binaryTargetIdentity(unadmitted).selection).toEqual({
      kind: "universal-slice",
      offset: 0x8000,
      size: 0x4000,
      cpu_type: null,
      cpu_subtype: null,
    });
  });

  it("binds the HEX digest and isolates coordinate joins by selection", () => {
    const target: Extract<BinaryTarget, { format: "intel-hex-program" }> = {
      kind: "executable",
      format: "intel-hex-program",
      path: "/fixture/toy.hex",
      sha256: SHA256,
      packedSha256: "b".repeat(64),
      architecture: "arm",
      availableArchitectures: ["arm"],
      bits: 32,
      byteOrder: "little",
      intelHex: {
        selection: { variant: "armv7-m", vectorAddress: 0x0800_0000 },
        declaredStart: null,
        initialStackPointer: 0x2000_1000,
        resetWord: 0x0800_0009,
        resetAddress: 0x0800_0008,
        regions: [
          {
            ordinal: 0,
            start: 0x0800_0000,
            length: 10,
            sha256: "b".repeat(64),
            firstLine: 2,
            lastLine: 2,
            recordCount: 1,
          },
        ],
        decodedBytes: 10,
      },
    };
    const identity = binaryTargetIdentity(target);
    expect(identity).toStrictEqual({
      kind: "file",
      sha256: SHA256,
      format: "intel-hex-program",
      architecture: "arm",
      selection: {
        kind: "addressed-program",
        version: 1,
        architecture_variant: "armv7-m",
        vector_table_address: "0x8000000",
      },
    });
    const copy = binaryTargetIdentity({ ...target, path: "/other/toy.hex" });
    const archive = binaryTargetIdentity({
      kind: "archive",
      format: "intel-hex",
      path: target.path,
      sha256: target.sha256,
    });
    for (const agrees of [sameTargetIdentity, sameTargetCoordinates]) {
      expect(agrees(identity, copy)).toBe(true);
      expect(agrees(identity, archive)).toBe(false);
      for (const selection of [
        { variant: "armv7-m", vectorAddress: 0x0800_0080 },
        { variant: "armv6-m", vectorAddress: 0x0800_0000 },
      ] as const) {
        const sibling = binaryTargetIdentity({
          ...target,
          intelHex: { ...target.intelHex, selection },
        });
        expect(agrees(identity, sibling)).toBe(false);
      }
    }
  });
});

describe("URL target identity", () => {
  const page = {
    kind: "url",
    url: "https://app.example.test/orders?id=1",
    origin: "https://app.example.test",
  } as const;

  it("separates two pages of one origin", () => {
    expect(urlTargetIdentitySchema.parse(page)).toEqual(page);
    expect(
      sameTargetIdentity(page, { ...page, url: "https://app.example.test/" }),
    ).toBe(false);
  });

  it.each([
    ["userinfo", { ...page, url: "https://user:pass@app.example.test/" }],
    ["a URL that does not parse", { ...page, url: "not a url" }],
    ["an origin the URL does not have", { ...page, origin: "https://x.test" }],
    ["a null origin for a tuple origin", { ...page, origin: null }],
  ])("refuses %s", (_case, identity) => {
    expect(urlTargetIdentitySchema.safeParse(identity).success).toBe(false);
  });
});
