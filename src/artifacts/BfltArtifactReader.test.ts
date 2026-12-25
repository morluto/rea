import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it } from "vitest";

import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { collectEntries } from "../../tests/fixtures/artifactEntries.js";
import { BfltArtifactReader } from "./BfltArtifactReader.js";
import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { bfltFile } from "../domain/bfltExecutable.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";

const TEXT = Buffer.from("0123456789abcdef");
const DATA = Buffer.from("datadata");

it("inventories a bFLT by magic with header facts and segment ranges", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await createTestTempFile(
      "rea-bflt-",
      "busybox",
      bfltFile({ text: TEXT, data: DATA, relocations: [0] }),
    ),
  );
  expect(snapshot.manifest.root_format).toBe("bflt");
  expect(snapshot.coverage.status).toBe("complete");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === "."),
  ).toMatchObject({
    artifact_kind: "container",
    format_metadata: { kind: "bflt", revision: 4, data_start: 80 },
  });
  expect(
    snapshot.occurrences
      .filter((row) => row.logical_path !== ".")
      .map((row) => [row.logical_path, row.source_location]),
  ).toEqual([
    ["data.bin", { offset: 80, length: 8 }],
    ["relocations.bin", { offset: 88, length: 4 }],
    ["text.bin", { offset: 0, length: 80 }],
  ]);
});

it("extracts inflated GZIP segments", async () => {
  const directory = await createTestTempDirectory("rea-bflt-extract-");
  const path = join(directory, "app.flt");
  await writeFile(path, bfltFile({ text: TEXT, data: DATA, flags: 0x05 }));
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "bflt",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    expect(
      (await readFile(join(extracted.output_root, "data.bin"))).toString(),
    ).toBe("datadata");
    const text = await readFile(join(extracted.output_root, "text.bin"));
    expect(text.subarray(64).toString()).toBe("0123456789abcdef");
  } finally {
    await resourceScope.close();
  }
});

it.each([
  ["stored", bfltFile({ text: TEXT, data: DATA }).subarray(0, 84)],
  ["GZDATA", bfltFile({ text: TEXT, data: DATA.subarray(0, 4), flags: 0x08 })],
] as const)(
  "retains complete text when %s data is short",
  async (kind, bytes) => {
    if (kind === "GZDATA") {
      const declaredEnd = 64 + TEXT.length + DATA.length;
      bytes.writeUInt32BE(declaredEnd, 16);
      bytes.writeUInt32BE(declaredEnd + 16, 20);
    }
    const path = await createTestTempFile(
      "rea-bflt-short-data-",
      "app.flt",
      bytes,
    );
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("unknown");
    const members = snapshot.occurrences.filter(
      (row) => row.logical_path !== ".",
    );
    expect(members).toMatchObject([
      { logical_path: "text.bin", source_location: { offset: 0, length: 80 } },
    ]);
    expect(members).toHaveLength(1);
  },
);

it.each(
  [0, 79, 80, 87].flatMap((offset) =>
    [0x01, 0x05, 0x09].map((flags) => ({ offset, flags })),
  ),
)(
  "keeps bFLT segments when a relocation table overlaps header/text/data at $offset (flags=$flags)",
  async ({ offset, flags }) => {
    const bytes = bfltFile({ text: TEXT, data: DATA, relocations: [0], flags });
    bytes.writeUInt32BE(offset, 28);
    const path = await createTestTempFile(
      "rea-bflt-reloc-start-",
      "app.flt",
      bytes,
    );
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.occurrences.map((row) => row.logical_path)).toEqual([
      ".",
      "data.bin",
      "text.bin",
    ]);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations.join(" ")).toContain(
      "starts before the end of the data segment",
    );
    expect(snapshot.occurrences[0]?.format_metadata).toMatchObject({
      reloc_start: offset,
      reloc_count: 1,
      relocations: [],
      relocations_truncated: false,
      out_of_range_relocation_count: null,
    });
  },
);

it.each([0x01, 0x05, 0x09])(
  "reports unmapped loader-image bytes before and after relocations (flags=%i)",
  async (flags) => {
    const snapshot = await scanCanonicalArtifactInventory(
      await createTestTempFile(
        "rea-bflt-unmapped-",
        "app.flt",
        bfltFile({
          text: TEXT,
          data: DATA,
          flags,
          relocations: [0],
          relocationGap: Buffer.from("gap!"),
          trailingBytes: Buffer.from("extra"),
        }),
      ),
    );
    expect(snapshot.occurrences.map((row) => row.logical_path)).toEqual([
      ".",
      "data.bin",
      "relocations.bin",
      "text.bin",
    ]);
    expect(snapshot.coverage.status).toBe("unknown");
    const source = flags === 0x01 ? "file" : "inflated image";
    expect(snapshot.limitations).toEqual(
      expect.arrayContaining([
        `4 unmapped byte(s) at offset 0x58 in the ${source} are not exposed as entries.`,
        `5 unmapped byte(s) at offset 0x60 in the ${source} are not exposed as entries.`,
      ]),
    );
  },
);

it.each([
  { name: "zero padding", tail: Buffer.alloc(16), flags: 0x05, text: null },
  {
    name: "erased flash",
    tail: Buffer.alloc(16, 0xff),
    flags: 0x09,
    text: { offset: 0, length: 80 },
  },
])(
  "keeps segments and reports $name after a compressed body",
  async ({ tail, flags, text }) => {
    const body = bfltFile({ text: TEXT, data: DATA, relocations: [0], flags });
    const snapshot = await scanCanonicalArtifactInventory(
      await createTestTempFile(
        "rea-bflt-tail-",
        "app.flt",
        Buffer.concat([body, tail]),
      ),
    );
    expect(
      snapshot.occurrences
        .filter((row) => row.logical_path !== ".")
        .map((row) => [row.logical_path, row.source_location]),
    ).toEqual([
      ["data.bin", null],
      ["relocations.bin", null],
      ["text.bin", text],
    ]);
    expect(snapshot.coverage.status).toBe("unknown");
    expect(snapshot.limitations).toContain(
      `16 unmapped byte(s) at offset 0x${body.length.toString(16)} in the file are not exposed as entries.`,
    );
  },
);

it("reports a header cut short after its magic as truncated", async () => {
  const bytes = bfltFile().subarray(0, 40);
  const reader = new BfltArtifactReader(
    await createTestTempFile("rea-bflt-short-header-", "app.flt", bytes),
  );
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "bflt",
        extent: { availableBytes: 40, requiredBytes: 64 },
      },
    });
  } finally {
    await reader.close();
  }
});

it("reports bytes after data when the relocation table is empty", async () => {
  const snapshot = await scanCanonicalArtifactInventory(
    await createTestTempFile(
      "rea-bflt-unmapped-",
      "app.flt",
      bfltFile({ text: TEXT, data: DATA, trailingBytes: Buffer.from("extra") }),
    ),
  );
  expect(snapshot.coverage.status).toBe("unknown");
  expect(snapshot.limitations).toContain(
    "5 unmapped byte(s) at offset 0x58 in the file are not exposed as entries.",
  );
});

it("reports unknown coverage when header revision or flag bits are unknown", async () => {
  for (const overrides of [
    { revision: 5, flags: 0x01 },
    { revision: 4, flags: 0x8000 },
  ]) {
    const snapshot = await scanCanonicalArtifactInventory(
      await createTestTempFile(
        "rea-bflt-unknown-header-",
        "app.flt",
        bfltFile({ text: TEXT, data: DATA, ...overrides }),
      ),
    );
    expect(snapshot.coverage.status).toBe("unknown");
  }
});
