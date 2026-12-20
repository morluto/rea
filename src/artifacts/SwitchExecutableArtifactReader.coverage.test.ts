import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { buildNro } from "../domain/switchExecutable.fixture.js";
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
