import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
import { readArtifactEntries } from "../../tests/fixtures/artifactEntries.js";
import {
  inventoryArtifact,
  materializeArtifactInventory,
  scanCanonicalArtifactInventory,
} from "../../tests/fixtures/artifactInventory.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../../tests/fixtures/temporaryDirectory.js";
import { parseBinaryTarget } from "../application/BinaryTargetResolver.js";
import { psxExe } from "../domain/psxExe.fixture.js";
import { PsxExeArtifactReader } from "./PsxExeArtifactReader.js";

const write = (bytes: Buffer, name = "SLUS_000.01"): Promise<string> =>
  createTestTempFile("rea-psx-", name, bytes);

describe("PS-X EXE reader", () => {
  it("serves the header and the text image as stored ranges", async () => {
    const exe = psxExe();
    const result = await readArtifactEntries(
      new PsxExeArtifactReader(await write(exe)),
    );
    expect(result.metadata).toMatchObject({
      kind: "psx-exe",
      initial_pc: 0x8001_0080,
      region: "north-america",
      size_agrees: true,
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(
      result.contents.get("header.bin")?.equals(exe.subarray(0, 0x800)),
    ).toBe(true);
    expect(result.contents.get("text.bin")?.equals(exe.subarray(0x800))).toBe(
      true,
    );
  });

  it("extracts the header and text image with their exact bytes", async () => {
    const exe = psxExe();
    const path = await write(exe);
    const snapshot = await scanCanonicalArtifactInventory(path);
    const output = join(await createTestTempDirectory("rea-psx-out-"), "out");
    const extracted = await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "psx-exe",
        outputRoot: output,
        occurrenceIds: snapshot.occurrences
          .filter((row) => row.logical_path !== ".")
          .map((row) => row.occurrence_id),
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect(extracted.artifacts.map((row) => row.relative_path).sort()).toEqual([
      "header.bin",
      "text.bin",
    ]);
    expect(
      (await readFile(join(output, "header.bin"))).equals(
        exe.subarray(0, 0x800),
      ),
    ).toBe(true);
    expect(
      (await readFile(join(output, "text.bin"))).equals(exe.subarray(0x800)),
    ).toBe(true);
  });

  it("classifies by magic, ignoring the name", async () => {
    const exe = psxExe();
    expect(classifyArtifactBytesAtPath("PSX.EXE", exe)).toEqual({
      kind: "container",
      format: "psx-exe",
    });
    expect(await parseBinaryTarget(await write(exe, "main.bin"))).toMatchObject(
      {
        ok: true,
        value: { kind: "archive", format: "psx-exe" },
      },
    );
  });

  it("inventories a truncated text image as unknown coverage", async () => {
    const exe = psxExe({ textSize: 0x1000, textBytes: 0x600 });
    const graph = await inventoryArtifact(await write(exe));
    expect(graph.manifest.root_format).toBe("psx-exe");
    expect(graph.manifest.root_sha256).toBe(
      createHash("sha256").update(exe).digest("hex"),
    );
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === "text.bin")
        ?.format_metadata,
    ).toEqual({
      kind: "psx-exe-entry",
      role: "text",
      load_address: 0x8001_0000,
    });
  });

  it("inventories nonzero reserved header bytes as unknown coverage", async () => {
    const exe = psxExe();
    exe[0x38] = 0x12;
    const result = await readArtifactEntries(
      new PsxExeArtifactReader(await write(exe)),
    );
    expect(result.coverage).toEqual([
      {
        status: "unknown",
        limitations: [
          "PS-X EXE header reserved bytes at 0x38..0x4B contain 1 nonzero byte(s), the first at offset 0x38; they are not interpreted.",
        ],
      },
    ]);
  });

  it("refuses a header cut short with the offset where the file ends", async () => {
    const exe = psxExe().subarray(0, 0x100);
    await expect(
      readArtifactEntries(new PsxExeArtifactReader(await write(exe))),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "psx-exe", offset: 0x100 },
    });
    expect(await parseBinaryTarget(await write(exe))).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "psx-exe" },
    });
  });

  it("reports a magic-only header as truncated through the resolved reader", async () => {
    const exe = psxExe().subarray(0, 8);
    const path = await write(exe, "magic-only.bin");
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "psx-exe" },
    });
    await expect(
      readArtifactEntries(new PsxExeArtifactReader(path)),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "psx-exe",
        offset: 8,
        extent: { availableBytes: 8, requiredBytes: 0x800 },
      },
    });
  });

  it("charges both members against artifact_limits.expanded_bytes", async () => {
    const exe = psxExe();
    const reader = closedAfterTest(
      new PsxExeArtifactReader(await write(exe), undefined, 16),
    );
    await expect(async () => {
      for await (const entry of reader.entries()) void entry;
    }).rejects.toMatchObject({
      reason: "limit",
      boundary: "capacity",
      readerLimit: {
        parameter: "artifact_limits.expanded_bytes",
        effective_value: 16,
        required_value: exe.length,
      },
    });
  });
});

it.each([4, 5, 6, 7])(
  "reports a file cut after %i bytes of the magic as a truncated header",
  async (availableBytes) => {
    const exe = psxExe().subarray(0, availableBytes);
    const path = await write(exe, "cut-magic.bin");
    expect(classifyArtifactBytesAtPath(path, exe)).toEqual({
      kind: "container",
      format: "psx-exe",
    });
    expect(await parseBinaryTarget(path)).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "psx-exe" },
    });
    await expect(
      readArtifactEntries(new PsxExeArtifactReader(path)),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: {
        kind: "truncated",
        format: "psx-exe",
        detail: `PS-X EXE header ends at 0x800; the file ends at offset 0x${availableBytes.toString(16)}.`,
        offset: availableBytes,
        field: "header",
        extent: { availableBytes, requiredBytes: 0x800 },
      },
    });
  },
);

it("keeps short leads, other bytes and retained prefixes out of the format", () => {
  const exe = psxExe();
  const otherLastByte = Buffer.concat([
    Buffer.from("PS-X EXF", "latin1"),
    exe.subarray(8, 16),
  ]);
  for (const [bytes, fileSize] of [
    [exe.subarray(0, 3), 3],
    [Buffer.from("PS-Y", "latin1"), 4],
    [otherLastByte, otherLastByte.length],
    [exe.subarray(0, 7), exe.length],
  ] as const)
    expect(
      classifyArtifactBytesAtPath("cut-magic.bin", bytes, fileSize).format,
    ).toBe("file");
});
