import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import {
  buildNro,
  buildNso,
  defaultText,
} from "../domain/switchExecutable.fixture.js";
import { SwitchExecutableArtifactReader } from "./SwitchExecutableArtifactReader.js";

const ICON = Buffer.from("icon-bytes");
const NACP = Buffer.from("nacp-bytes");
const ASET_HEADER_BYTES = 0x38;

const assetNro = (): Buffer => buildNro({ assets: { icon: ICON, nacp: NACP } });

const insertAssetGapMovingLaterAssets = (relative: number, gap: Buffer) => {
  const image = assetNro();
  const aset = image.readUInt32LE(0x18);
  const at = aset + relative;
  const gapped = Buffer.concat([
    image.subarray(0, at),
    gap,
    image.subarray(at),
  ]);
  for (let index = 0; index < 3; index += 1) {
    const field = aset + 0x08 + index * 0x10;
    const offset = gapped.readBigUInt64LE(field);
    if (gapped.readBigUInt64LE(field + 8) > 0n && offset >= BigInt(relative))
      gapped.writeBigUInt64LE(offset + BigInt(gap.length), field);
  }
  return { image: gapped, aset, gapOffset: at };
};

const inventory = async (image: Buffer) => {
  const path = await createTestTempFile("rea-nro-coverage-", "app.nro", image);
  const snapshot = await scanCanonicalArtifactInventory(path);
  const reader = new SwitchExecutableArtifactReader(path, "nro");
  const assets: Record<string, string> = {};
  let limitations: readonly string[] | undefined;
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (coverage) => (limitations = coverage.limitations),
    }))
      if (entry.path.startsWith("assets/"))
        assets[entry.path] = (await buffer(await reader.open(entry))).toString(
          "latin1",
        );
  } finally {
    await reader.close();
  }
  return { snapshot, assets, limitations };
};

const DECLARED_ASSETS = {
  "assets/icon.jpg": ICON.toString("latin1"),
  "assets/control.nacp": NACP.toString("latin1"),
};

it("keeps contiguous ASET assets complete", async () => {
  const { snapshot, assets, limitations } = await inventory(assetNro());
  expect(snapshot.coverage.status).toBe("complete");
  expect(limitations).toEqual([]);
  expect(assets).toEqual(DECLARED_ASSETS);
});

it.each([
  ["the ASET header and the icon", ASET_HEADER_BYTES],
  ["the icon and the NACP", ASET_HEADER_BYTES + ICON.length],
])(
  "reports undeclared bytes between %s as unknown coverage",
  async (_between, relative) => {
    const { image, gapOffset } = insertAssetGapMovingLaterAssets(
      relative,
      Buffer.alloc(16, 0xa5),
    );
    const { snapshot, assets, limitations } = await inventory(image);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(limitations).toEqual([
      `NRO has 16 byte(s) in 1 range(s) between the ASET header and its declared asset ranges, the first at offset ${String(gapOffset)}; they are not interpreted.`,
    ]);
    expect(assets).toEqual(DECLARED_ASSETS);
  },
);

it("counts every undeclared ASET range and keeps the suffix limitation", async () => {
  const first = insertAssetGapMovingLaterAssets(
    ASET_HEADER_BYTES,
    Buffer.alloc(4, 0x11),
  );
  const aset = first.aset;
  const iconEnd = ASET_HEADER_BYTES + 4 + ICON.length;
  const at = aset + iconEnd;
  const image = Buffer.concat([
    first.image.subarray(0, at),
    Buffer.alloc(3, 0x22),
    first.image.subarray(at),
    Buffer.from("extra"),
  ]);
  image.writeBigUInt64LE(BigInt(iconEnd + 3), aset + 0x18);
  const { snapshot, assets, limitations } = await inventory(image);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(limitations).toEqual([
    `NRO has 7 byte(s) in 2 range(s) between the ASET header and its declared asset ranges, the first at offset ${String(first.gapOffset)}; they are not interpreted.`,
    `NRO has 5 byte(s) at offset ${String(image.length - 5)} after the ASET header and declared asset ranges; they are not interpreted.`,
  ]);
  expect(assets).toEqual(DECLARED_ASSETS);
});

it("counts only file bytes when an asset range starts past the end of the file", async () => {
  const image = assetNro();
  const aset = image.readUInt32LE(0x18);
  const nacpStart = aset + ASET_HEADER_BYTES + ICON.length;
  image.writeBigUInt64LE(0x1000n, aset + 0x18);
  const path = await createTestTempFile("rea-nro-coverage-", "app.nro", image);
  const reader = new SwitchExecutableArtifactReader(path, "nro");
  let limitations: readonly string[] = [];
  try {
    for await (const _entry of reader.entries(undefined, {
      onCoverage: (coverage) => (limitations = coverage.limitations),
    }));
  } finally {
    await reader.close();
  }
  expect(limitations).toContain(
    `NRO has ${String(image.length - nacpStart)} byte(s) in 1 range(s) between the ASET header and its declared asset ranges, the first at offset ${String(nacpStart)}; they are not interpreted.`,
  );
});

const NSO_SEGMENTS = {
  "text.bin": defaultText().toString("latin1"),
  "rodata.bin": "read-only data segment",
  "data.bin": "writable data",
};

const nroText = Buffer.alloc(0x20, 0x22);
nroText.write("MOD0", 0, "latin1");
const NRO_SEGMENTS = {
  "text.bin": nroText.toString("latin1"),
  "rodata.bin": "nro rodata",
  "data.bin": "nro data",
};

const readSegments = async (
  image: Buffer,
  format: "nso" | "nro",
  open = true,
) => {
  const path = await createTestTempFile(
    "rea-switch-coverage-",
    format === "nso" ? "main.nso" : "app.nro",
    image,
  );
  const reader = new SwitchExecutableArtifactReader(path, format);
  const contents: Record<string, string> = {};
  let status: string | undefined;
  let limitations: readonly string[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (coverage) => {
        status = coverage.status;
        limitations = coverage.limitations;
      },
    }))
      if (open && entry.path.endsWith(".bin") && !entry.path.includes("/"))
        contents[entry.path] = (
          await buffer(await reader.open(entry))
        ).toString("latin1");
  } finally {
    await reader.close();
  }
  return { status, limitations, contents };
};

const insertBytes = (image: Buffer, at: number, gap: Buffer): Buffer =>
  Buffer.concat([image.subarray(0, at), gap, image.subarray(at)]);

const insertNsoGap = (at: number, gap: Buffer, shiftFrom: number): Buffer => {
  const image = buildNso();
  const gapped = insertBytes(image, at, gap);
  for (let index = shiftFrom; index < 3; index += 1) {
    const field = 0x10 + index * 0x10;
    gapped.writeUInt32LE(image.readUInt32LE(field) + gap.length, field);
  }
  return gapped;
};

const insertNroGap = (
  image: Buffer,
  at: number,
  gap: Buffer,
  shiftFrom: number,
): Buffer => {
  const gapped = insertBytes(image, at, gap);
  for (let index = shiftFrom; index < 3; index += 1) {
    const field = 0x20 + index * 8;
    gapped.writeUInt32LE(image.readUInt32LE(field) + gap.length, field);
  }
  gapped.writeUInt32LE(image.readUInt32LE(0x18) + gap.length, 0x18);
  return gapped;
};

it.each([
  ["the header and the text segment", 0x100, 0],
  ["the text and rodata segments", buildNso().readUInt32LE(0x20), 1],
])(
  "reports undeclared NSO bytes between %s as unknown coverage",
  async (_between, at, shiftFrom) => {
    const image = insertNsoGap(at, Buffer.alloc(16, 0xa5), shiftFrom);
    const { status, limitations, contents } = await readSegments(image, "nso");
    expect(status).toBe("unknown");
    expect(limitations).toEqual([
      `NSO has 16 byte(s) in 1 range(s) inside the NSO image outside its header and declared module-name and segment ranges, the first at offset ${String(at)}; they are not interpreted.`,
    ]);
    expect(contents).toEqual(NSO_SEGMENTS);
  },
);

it("keeps a declared NSO module name complete and counts bytes after it", async () => {
  const name = Buffer.from("module\0");
  const named = insertNsoGap(0x100, name, 0);
  named.writeUInt32LE(0x100, 0x1c);
  named.writeUInt32LE(name.length, 0x2c);
  const clean = await readSegments(named, "nso");
  expect(clean.status).toBe("complete");
  expect(clean.limitations).toEqual([]);
  expect(clean.contents).toEqual(NSO_SEGMENTS);

  const gapped = insertBytes(
    named,
    0x100 + name.length,
    Buffer.alloc(16, 0xa5),
  );
  for (let index = 0; index < 3; index += 1) {
    const field = 0x10 + index * 0x10;
    gapped.writeUInt32LE(named.readUInt32LE(field) + 16, field);
  }
  const { status, limitations, contents } = await readSegments(gapped, "nso");
  expect(status).toBe("unknown");
  expect(limitations).toEqual([
    `NSO has 16 byte(s) in 1 range(s) inside the NSO image outside its header and declared module-name and segment ranges, the first at offset ${String(0x100 + name.length)}; they are not interpreted.`,
  ]);
  expect(contents).toEqual(NSO_SEGMENTS);
});

it("counts every undeclared NSO range and keeps the suffix limitation", async () => {
  const first = insertNsoGap(0x100, Buffer.alloc(4, 0x11), 0);
  const dataOffset = first.readUInt32LE(0x30);
  const gapped = insertBytes(first, dataOffset, Buffer.alloc(3, 0x22));
  gapped.writeUInt32LE(dataOffset + 3, 0x30);
  const image = Buffer.concat([gapped, Buffer.from("extra")]);
  const { status, limitations, contents } = await readSegments(image, "nso");
  expect(status).toBe("unknown");
  expect(limitations).toEqual([
    "NSO has 7 byte(s) in 2 range(s) inside the NSO image outside its header and declared module-name and segment ranges, the first at offset 256; they are not interpreted.",
    `5 byte(s) starting at offset ${String(image.length - 5)} after the NSO stored segments were not explained or exposed as entries.`,
  ]);
  expect(contents).toEqual(NSO_SEGMENTS);
});

it.each([
  ["the header and the text segment", 0x80, 0],
  ["the rodata and data segments", buildNro().readUInt32LE(0x30), 2],
])(
  "reports undeclared NRO bytes between %s as unknown coverage",
  async (_between, at, shiftFrom) => {
    const image = insertNroGap(
      buildNro(),
      at,
      Buffer.alloc(16, 0xa5),
      shiftFrom,
    );
    const { status, limitations, contents } = await readSegments(image, "nro");
    expect(status).toBe("unknown");
    expect(limitations).toEqual([
      `NRO has 16 byte(s) in 1 range(s) inside the NRO image outside its header and declared segment ranges, the first at offset ${String(at)}; they are not interpreted.`,
    ]);
    expect(contents).toEqual(NRO_SEGMENTS);
  },
);

it("counts every undeclared NRO range and keeps its ASET assets", async () => {
  const first = insertNroGap(assetNro(), 0x80, Buffer.alloc(4, 0x11), 0);
  const dataOffset = first.readUInt32LE(0x30);
  const image = insertNroGap(first, dataOffset, Buffer.alloc(3, 0x22), 2);
  const { snapshot, assets, limitations } = await inventory(image);
  expect(snapshot.coverage.status).toBe("unknown");
  expect(limitations).toEqual([
    "NRO has 7 byte(s) in 2 range(s) inside the NRO image outside its header and declared segment ranges, the first at offset 128; they are not interpreted.",
  ]);
  expect(assets).toEqual(DECLARED_ASSETS);
  const { contents } = await readSegments(image, "nro");
  expect(contents).toEqual(NRO_SEGMENTS);
});

it("counts only file bytes when an NRO segment range starts past the end of the file", async () => {
  const image = buildNro();
  const dataOffset = image.readUInt32LE(0x30);
  const dataSize = image.readUInt32LE(0x34);
  image.writeUInt32LE(0x1000, 0x30);
  image.writeUInt32LE(0x1000 + dataSize, 0x18);
  const { status, limitations } = await readSegments(image, "nro", false);
  expect(status).toBe("unknown");
  expect(limitations).toEqual([
    `data segment is truncated: it declares ${String(dataSize)} bytes at offset 4096 but the file has ${String(image.length)} bytes`,
    `NRO has ${String(image.length - dataOffset)} byte(s) in 1 range(s) inside the NRO image outside its header and declared segment ranges, the first at offset ${String(dataOffset)}; they are not interpreted.`,
    `NRO declares an image size of ${String(0x1000 + dataSize)} bytes but the file has ${String(image.length)} bytes; the missing ${String(0x1000 + dataSize - image.length)} bytes were not read.`,
  ]);
});

it("counts only the NSO bytes a declared module name does not cover", async () => {
  const name = Buffer.from("module\0");
  const named = insertNsoGap(0x100, name, 0);
  const gapped = insertBytes(
    named,
    0x100 + name.length,
    Buffer.alloc(16, 0xa5),
  );
  for (let index = 0; index < 3; index += 1) {
    const field = 0x10 + index * 0x10;
    gapped.writeUInt32LE(named.readUInt32LE(field) + 16, field);
  }
  gapped.writeUInt32LE(0x100, 0x1c);
  gapped.writeUInt32LE(name.length + 8, 0x2c);
  const { status, limitations, contents } = await readSegments(gapped, "nso");
  expect(status).toBe("unknown");
  expect(limitations).toEqual([
    `NSO has 8 byte(s) in 1 range(s) inside the NSO image outside its header and declared module-name and segment ranges, the first at offset ${String(0x100 + name.length + 8)}; they are not interpreted.`,
  ]);
  expect(contents).toEqual(NSO_SEGMENTS);
});

it("reports undeclared NRO bytes after the last segment inside the image", async () => {
  const clean = buildNro();
  const image = Buffer.concat([clean, Buffer.alloc(16, 0xa5)]);
  image.writeUInt32LE(clean.readUInt32LE(0x18) + 16, 0x18);
  const { status, limitations, contents } = await readSegments(image, "nro");
  expect(status).toBe("unknown");
  expect(limitations).toEqual([
    `NRO has 16 byte(s) in 1 range(s) inside the NRO image outside its header and declared segment ranges, the first at offset ${String(clean.length)}; they are not interpreted.`,
  ]);
  expect(contents).toEqual(NRO_SEGMENTS);
});
