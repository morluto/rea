import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it, vi } from "vitest";
import { openRegularFile } from "../filesystem/RegularFile.js";

import { extractArtifact } from "./extraction/ArtifactExtraction.js";
import { ArtifactResourceScope } from "../resources/ArtifactResourceScope.js";
import { mqlProgram } from "../domain/mqlProgram.fixture.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { scanCanonicalArtifactInventory } from "../../tests/fixtures/artifactInventory.js";
import {
  collectEntries,
  readArtifactEntries,
} from "../../tests/fixtures/artifactEntries.js";
import { MqlProgramArtifactReader } from "./MqlProgramArtifactReader.js";
import { MQL_PROGRAM_RESOURCE_RECORD_BYTES } from "../domain/mqlProgram.js";

const inspectProgram = async (bytes: Buffer, expandedBytes?: number) =>
  readArtifactEntries(
    new MqlProgramArtifactReader(
      await createTestTempFile("rea-mql-gaps-", "Program.ex5", bytes),
      undefined,
      expandedBytes,
    ),
  );

const withResourceTail = (tail: Buffer, container: "ex4" | "ex5" = "ex5") => {
  const original = mqlProgram({
    container,
    body: Buffer.from("BODY"),
    resources: [{ name: "a", payload: Buffer.from("RESOURCE") }],
  });
  const bytes = Buffer.concat([original, tail]);
  bytes.writeUInt32LE(bytes.length - bytes.readUInt32LE(0x18), 0x1c);
  return { bytes, tailOffset: original.length };
};

it.each(["ex4", "ex5"] as const)(
  "reports only nonzero bytes beyond %s resource slots",
  async (container) => {
    const { bytes, tailOffset } = withResourceTail(
      Buffer.concat([Buffer.alloc(3), Buffer.from("HIDDEN"), Buffer.alloc(5)]),
      container,
    );
    const result = await inspectProgram(bytes);
    expect(result.contents.get("resources/0000.stored")?.toString()).toBe(
      "RESOURCE",
    );
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `6 non-NUL byte(s) outside the MQL resource slots, the first at offset ${String(tailOffset + 3)}, were not exposed as entries.`,
        ],
      },
    ]);
  },
);

it("keeps resource-slot alignment and an all-NUL suffix complete", async () => {
  const { bytes } = withResourceTail(Buffer.alloc(18));
  const result = await inspectProgram(bytes);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
});

it("checks a short final gap read without counting stale bytes from the previous chunk", async () => {
  const chunk = 64 * 1024;
  const tail = Buffer.alloc(2 * chunk + 4);
  tail[chunk + 3] = 0x41;
  tail[chunk * 2 - 1] = 0x42;
  tail[chunk * 2] = 0x43;
  const { bytes, tailOffset } = withResourceTail(tail);
  const result = await inspectProgram(bytes);
  expect(result.coverage[0]?.limitations).toEqual([
    `3 non-NUL byte(s) outside the MQL resource slots, the first at offset ${String(tailOffset + chunk + 3)}, were not exposed as entries.`,
  ]);
});

it.each([12, 26])(
  "distinguishes unchecked from observed bytes with scan allowance %i",
  async (allowance) => {
    const { bytes, tailOffset } = withResourceTail(
      Buffer.concat([Buffer.alloc(12), Buffer.from("HIDDEN")]),
    );
    const result = await inspectProgram(bytes, allowance);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          allowance === 12
            ? `14 byte(s) outside the MQL resource slots, the first at offset ${String(tailOffset + 4)}, were not checked because the optional scan exhausted artifact_limits.expanded_bytes.`
            : `6 non-NUL byte(s) outside the MQL resource slots, the first at offset ${String(tailOffset + 12)}, were not exposed as entries.`,
        ],
      },
    ]);
  },
);

it.each(["ex4", "ex5"] as const)(
  "reports nonzero %s resource slot padding as unknown coverage",
  async (container) => {
    const bytes = mqlProgram({
      container,
      resources: [
        { name: "a", payload: Buffer.from("HELLO") },
        { name: "b", payload: Buffer.alloc(20, 0x41) },
      ],
    });
    const table = bytes.readUInt32LE(0x18);
    const payload = table + 2 * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
    bytes.fill(0x42, payload + 5, payload + 16);
    bytes.fill(0x43, payload + 16 + 20, payload + 48);
    const result = await inspectProgram(bytes);
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          `23 non-NUL byte(s) in MQL resource slot padding, the first at offset ${String(payload + 5)}, were not exposed as entries.`,
        ],
      },
    ]);
  },
);

it("reports slot padding the scan allowance cannot reach as unchecked", async () => {
  const bytes = mqlProgram({
    resources: ["a", "b", "c", "d"].map((name) => ({
      name,
      payload: Buffer.from("HELLO"),
    })),
  });
  const table = bytes.readUInt32LE(0x18);
  const payload = table + 4 * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
  bytes.fill(0x42, payload + 60, payload + 64);
  const result = await inspectProgram(bytes, 40);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `4 byte(s) in MQL resource slot padding, the first at offset ${String(payload + 60)}, were not checked because the optional scan exhausted artifact_limits.expanded_bytes.`,
      ],
    },
  ]);
});

it("checks an interior gap while preserving resources in reversed table order", async () => {
  const original = mqlProgram({
    body: Buffer.from("BODY"),
    resources: [
      { name: "a", payload: Buffer.alloc(16, 0x41) },
      { name: "b", payload: Buffer.alloc(16, 0x42) },
    ],
  });
  const table = original.readUInt32LE(0x18);
  const payload = table + 2 * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
  const bytes = Buffer.concat([
    original.subarray(0, payload + 16),
    Buffer.alloc(16, 0x78),
    original.subarray(payload + 16),
  ]);
  bytes.writeUInt32LE(32, table);
  bytes.writeUInt32LE(0, table + MQL_PROGRAM_RESOURCE_RECORD_BYTES);
  bytes.writeUInt32LE(bytes.length - table, 0x1c);
  const result = await inspectProgram(bytes);
  expect(
    result.contents
      .get("resources/0000.stored")
      ?.equals(Buffer.alloc(16, 0x42)),
  ).toBe(true);
  expect(
    result.contents
      .get("resources/0001.stored")
      ?.equals(Buffer.alloc(16, 0x41)),
  ).toBe(true);
  expect(result.coverage[0]?.limitations).toEqual([
    `16 non-NUL byte(s) outside the MQL resource slots, the first at offset ${String(payload + 16)}, were not exposed as entries.`,
  ]);
});

it("keeps aliased resource slots complete", async () => {
  const original = mqlProgram({
    resources: [
      { name: "a", payload: Buffer.alloc(8, 0x41) },
      { name: "b", payload: Buffer.alloc(8, 0x42) },
    ],
  });
  const table = original.readUInt32LE(0x18);
  const bytes = original.subarray(0, original.length - 16);
  bytes.writeUInt32LE(0, table + MQL_PROGRAM_RESOURCE_RECORD_BYTES);
  bytes.writeUInt32LE(bytes.length - table, 0x1c);
  const result = await inspectProgram(bytes);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(
    result.contents.get("resources/0001.stored")?.equals(Buffer.alloc(8, 0x41)),
  ).toBe(true);
});

it("keeps a shorter alias from shrinking a resource slot", async () => {
  const original = mqlProgram({
    resources: [
      { name: "long", payload: Buffer.alloc(32, 0x41) },
      { name: "short", payload: Buffer.alloc(8, 0x42) },
    ],
  });
  const table = original.readUInt32LE(0x18);
  const bytes = original.subarray(0, original.length - 16);
  bytes.writeUInt32LE(0, table + MQL_PROGRAM_RESOURCE_RECORD_BYTES);
  bytes.writeUInt32LE(bytes.length - table, 0x1c);
  const result = await inspectProgram(bytes);
  expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
  expect(
    result.contents
      .get("resources/0000.stored")
      ?.equals(Buffer.alloc(32, 0x41)),
  ).toBe(true);
  expect(
    result.contents.get("resources/0001.stored")?.equals(Buffer.alloc(8, 0x41)),
  ).toBe(true);
});

it("shares the scan allowance across gaps and reports the first unchecked offset", async () => {
  const original = mqlProgram({
    body: Buffer.from("BODY"),
    resources: [
      { name: "a", payload: Buffer.alloc(8, 0x41) },
      { name: "b", payload: Buffer.alloc(8, 0x42) },
    ],
  });
  const table = original.readUInt32LE(0x18);
  const payload = table + 2 * MQL_PROGRAM_RESOURCE_RECORD_BYTES;
  const bytes = Buffer.concat([
    original.subarray(0, payload),
    Buffer.alloc(16),
    original.subarray(payload, payload + 16),
    Buffer.alloc(4),
    Buffer.from("HIDDEN"),
    Buffer.alloc(6),
    original.subarray(payload + 16),
  ]);
  bytes.writeUInt32LE(16, table);
  bytes.writeUInt32LE(48, table + MQL_PROGRAM_RESOURCE_RECORD_BYTES);
  bytes.writeUInt32LE(bytes.length - table, 0x1c);
  const result = await inspectProgram(bytes, 20);
  expect(result.coverage).toEqual([
    {
      status: "unknown",
      limitations: [
        `16 byte(s) outside the MQL resource slots, the first at offset ${String(payload + 32)}, were not checked because the optional scan exhausted artifact_limits.expanded_bytes.`,
        `12 byte(s) in MQL resource slot padding, the first at offset ${String(payload + 28)}, were not checked because the optional scan exhausted artifact_limits.expanded_bytes.`,
      ],
    },
  ]);
});

it("stops optional gap reads after the reader is closed", async () => {
  const { bytes, tailOffset } = withResourceTail(Buffer.alloc(2 * 64 * 1024));
  const path = await createTestTempFile("rea-mql-close-", "Program.ex5", bytes);
  const admitted = await openRegularFile(path, { symlinks: "reject" });
  const reader = new MqlProgramArtifactReader(path, admitted);
  const nativeRead = admitted.handle.read.bind(admitted.handle);
  let closing: Promise<void> | undefined;
  const offsets: number[] = [];
  const reads = vi.spyOn(admitted.handle, "read").mockImplementation((async (
    ...args: unknown[]
  ) => {
    const result = await Reflect.apply(nativeRead, admitted.handle, args);
    if (typeof args[3] === "number" && args[3] >= tailOffset) {
      offsets.push(args[3]);
      closing ??= reader.close();
    }
    return result;
  }) as typeof admitted.handle.read);
  try {
    await expect(collectEntries(reader)).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(offsets).toEqual([tailOffset]);
  } finally {
    reads.mockRestore();
    await closing;
    await reader.close();
    await admitted.handle.close();
  }
});

it("inventories an EX5 program and extracts its stored ranges unchanged", async () => {
  const body = Buffer.from("opaque-code-body");
  const payload = Buffer.from("stored-bitmap");
  const path = await createTestTempFile(
    "rea-ex5-",
    "Expert.ex5",
    mqlProgram({ body, resources: [{ name: "res\\Close.bmp", payload }] }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("mql-program");
  expect(snapshot.coverage).toMatchObject({ status: "complete" });
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "mql-program",
    program_type: "expert",
    build: 6275,
    resource_count: 1,
  });
  expect(
    snapshot.occurrences.find(
      (row) => row.logical_path === "resources/0000.stored",
    ),
  ).toMatchObject({
    format_metadata: {
      kind: "mql-program-entry",
      role: "resource",
      name: "res\\Close.bmp",
    },
  });

  const directory = await createTestTempDirectory("rea-ex5-extract-");
  const resourceScope = new ArtifactResourceScope();
  try {
    const extracted = await extractArtifact({
      inputPath: path,
      inputFormat: "mql-program",
      outputRoot: join(directory, "out"),
      environment: process.env,
      integrityPolicy: "fail",
      resourceScope,
    });
    const stored = (path: string) =>
      readFile(join(extracted.output_root, path));
    expect((await stored("body.stored")).equals(body)).toBe(true);
    expect((await stored("resources/0000.stored")).equals(payload)).toBe(true);
  } finally {
    await resourceScope.close();
  }
});

it("inventories an EX4 library with its container and program type", async () => {
  const path = await createTestTempFile(
    "rea-ex4-",
    "stdlib.ex4",
    mqlProgram({ container: "ex4", programType: 3 }),
  );
  const snapshot = await scanCanonicalArtifactInventory(path);
  expect(snapshot.manifest.root_format).toBe("mql-program");
  expect(
    snapshot.occurrences.find((row) => row.logical_path === ".")
      ?.format_metadata,
  ).toMatchObject({
    kind: "mql-program",
    container: "ex4",
    program_type: "library",
    body: { offset: 0x2e8 },
  });
});

it("refuses a truncated header with the format and extent", async () => {
  const path = await createTestTempFile(
    "rea-ex5-",
    "Short.ex5",
    mqlProgram().subarray(0, 0x80),
  );
  await expect(scanCanonicalArtifactInventory(path)).rejects.toMatchObject({
    reason: "truncated",
  });
});

it("reports a resource payload cut before the declared section end as truncated", async () => {
  const bytes = mqlProgram({
    resources: [{ name: "a", payload: Buffer.alloc(16, 1) }],
  });
  const cut = bytes.subarray(0, bytes.length - 8);
  await expect(inspectProgram(cut)).rejects.toMatchObject({
    reason: "truncated",
    parseFailure: {
      kind: "truncated",
      format: "mql-program",
      offset: 0x1c,
      field: "resource_section",
      extent: { availableBytes: cut.length, requiredBytes: bytes.length },
    },
  });
});

it("charges every resource record that shares one payload against expanded_bytes", async () => {
  const bytes = mqlProgram({
    resources: ["a", "b", "c"].map((name) => ({
      name,
      payload: Buffer.alloc(16, name),
    })),
  });
  const table = bytes.readUInt32LE(0x18);
  for (const record of [1, 2])
    bytes.writeUInt32LE(0, table + record * MQL_PROGRAM_RESOURCE_RECORD_BYTES);
  const path = await createTestTempFile("rea-ex5-", "Shared.ex5", bytes);

  const admitted = new MqlProgramArtifactReader(path, undefined, 65);
  try {
    expect(await collectEntries(admitted)).toHaveLength(4);
  } finally {
    await admitted.close();
  }
  const refused = new MqlProgramArtifactReader(path, undefined, 64);
  try {
    await expect(collectEntries(refused)).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 64,
        required_value: 65,
      },
    });
  } finally {
    await refused.close();
  }
});
