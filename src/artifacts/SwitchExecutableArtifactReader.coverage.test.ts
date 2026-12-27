import { buffer } from "node:stream/consumers";

import { expect, it } from "vitest";

import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import { createTestTempFile } from "../../tests/fixtures/temporaryDirectory.js";
import { buildNro, buildNso } from "../domain/switchExecutable.fixture.js";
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

const GAP = Buffer.alloc(0x40, 0xa5);

const insertAt = (
  image: Buffer,
  at: number,
  offsetFields: readonly number[],
) => {
  const gapped = Buffer.concat([
    image.subarray(0, at),
    GAP,
    image.subarray(at),
  ]);
  for (const field of offsetFields)
    gapped.writeUInt32LE(gapped.readUInt32LE(field) + GAP.length, field);
  return gapped;
};

const imageCoverage = async (
  name: `${string}.${"nso" | "nro"}`,
  image: Buffer,
) => {
  const path = await createTestTempFile("rea-switch-interior-", name, image);
  const snapshot = await scanCanonicalArtifactInventory(path);
  const reader = new SwitchExecutableArtifactReader(
    path,
    name.endsWith(".nso") ? "nso" : "nro",
  );
  let limitations: readonly string[] | undefined;
  try {
    for await (const _entry of reader.entries(undefined, {
      onCoverage: (coverage) => (limitations = coverage.limitations),
    }));
  } finally {
    await reader.close();
  }
  return { status: snapshot.coverage.status, limitations };
};

it.each([
  { offset: 0x08, size: 4, nonzeroOffset: 0x0b },
  { offset: 0x6c, size: 28, nonzeroOffset: 0x87 },
])(
  "reports nonzero bytes in the reserved NSO header range at $offset",
  async ({ offset, size, nonzeroOffset }) => {
    const image = buildNso({ compress: [false, false, false] });
    image[nonzeroOffset] = 0xa5;
    expect(await imageCoverage("reserved.nso", image)).toEqual({
      status: "unknown",
      limitations: [
        `NSO reserved header range at byte offset ${String(offset)} (${String(size)} bytes) contains nonzero data with unknown meaning.`,
      ],
    });
  },
);

it.each([0x64, 0x67])(
  "reports a nonzero byte at %i in the reserved NRO header range",
  async (nonzeroOffset) => {
    const image = buildNro();
    image[nonzeroOffset] = 0xa5;
    expect(await imageCoverage("reserved.nro", image)).toEqual({
      status: "unknown",
      limitations: [
        "NRO reserved header range at byte offset 100 (4 bytes) contains nonzero data with unknown meaning.",
      ],
    });
  },
);

it("reports an NRO additional header that it does not interpret", async () => {
  const image = buildNro();
  image.writeUInt32LE(0x80, 0x3c);
  expect(await imageCoverage("additional.nro", image)).toEqual({
    status: "unknown",
    limitations: [
      "The NRO header records an additional header at byte offset 128; REA does not interpret it or any compression it describes.",
    ],
  });
});

it("keeps an NRO with an entry branch, HOMEBREW tag and DSO handle complete", async () => {
  const image = buildNro();
  image.writeUInt32LE(0x14000020, 0);
  image.write("HOMEBREW", 0x08, "latin1");
  image.writeUInt32LE(0x1000, 0x60);
  expect(await imageCoverage("homebrew.nro", image)).toEqual({
    status: "complete",
    limitations: [],
  });
});

it("reports bytes between NSO stored segments as unknown coverage", async () => {
  const image = buildNso({ compress: [false, false, false] });
  const gapOffset = image.readUInt32LE(0x10) + image.readUInt32LE(0x60);
  const coverage = await imageCoverage(
    "gap.nso",
    insertAt(image, gapOffset, [0x20, 0x30]),
  );
  expect(coverage).toEqual({
    status: "unknown",
    limitations: [
      `NSO has 64 byte(s) in 1 range(s) between the header, the module name and the stored segments, the first at offset ${String(gapOffset)}; they were not explained or exposed as entries.`,
    ],
  });
});

it.each([
  [
    "between text and rodata",
    (image: Buffer) => image.readUInt32LE(0x20) + image.readUInt32LE(0x24),
    [0x18, 0x28, 0x30],
  ],
  [
    "after data inside the declared size",
    (image: Buffer) => image.length,
    [0x18],
  ],
] as const)(
  "reports NRO image bytes %s as unknown coverage",
  async (_where, gapAt, fields) => {
    const image = buildNro();
    const gapOffset = gapAt(image);
    const coverage = await imageCoverage(
      "gap.nro",
      insertAt(image, gapOffset, fields),
    );
    expect(coverage).toEqual({
      status: "unknown",
      limitations: [
        `NRO has 64 byte(s) in 1 range(s) inside its declared image that no segment covers, the first at offset ${String(gapOffset)}; they are not interpreted.`,
      ],
    });
  },
);

it.each([
  [
    "gap.nso",
    () => {
      const image = buildNso({ compress: [false, false, false] });
      const at = image.readUInt32LE(0x10) + image.readUInt32LE(0x60);
      return { at, image: insertAt(image, at, [0x20, 0x30]) };
    },
    "between the header, the module name and the stored segments",
    "they were not explained or exposed as entries.",
  ],
  [
    "gap.nro",
    () => {
      const image = buildNro();
      const at = image.readUInt32LE(0x20) + image.readUInt32LE(0x24);
      return { at, image: insertAt(image, at, [0x18, 0x28, 0x30]) };
    },
    "inside its declared image that no segment covers",
    "they are not interpreted.",
  ],
] as const)(
  "counts only present bytes when %s ends inside an interior gap",
  async (name, build, where, outcome) => {
    const { at, image } = build();
    const coverage = await imageCoverage(name, image.subarray(0, at + 4));
    expect(coverage.status).toBe("unknown");
    expect(coverage.limitations).toContain(
      `${name.endsWith(".nso") ? "NSO" : "NRO"} has 4 byte(s) in 1 range(s) ${where}, the first at offset ${String(at)}; ${outcome}`,
    );
  },
);

it("keeps contiguous NSO and NRO images complete", async () => {
  expect(
    await imageCoverage(
      "plain.nso",
      buildNso({ compress: [false, false, false] }),
    ),
  ).toEqual({ status: "complete", limitations: [] });
  expect(await imageCoverage("plain.nro", buildNro())).toEqual({
    status: "complete",
    limitations: [],
  });
});
