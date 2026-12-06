import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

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
import {
  CHROMIUM_PAK_FIXTURE_RESOURCES,
  chromiumPak,
} from "../domain/chromiumPak.fixture.js";
import { ChromiumPakArtifactReader } from "./ChromiumPakArtifactReader.js";

const write = (bytes: Buffer, name = "resources.pak"): Promise<string> =>
  createTestTempFile("rea-pak-", name, bytes);

const resource = (id: number): Buffer =>
  CHROMIUM_PAK_FIXTURE_RESOURCES.find(([at]) => at === id)![1];

describe("Chromium resource pack reader", () => {
  it("serves each resource and alias as its stored bytes", async () => {
    const pak = chromiumPak();
    const result = await readArtifactEntries(
      new ChromiumPakArtifactReader(await write(pak)),
    );
    expect(result.metadata).toMatchObject({
      kind: "chromium-pak",
      version: 5,
      resource_count: 4,
      alias_count: 1,
    });
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    for (const id of [101, 205, 307, 409])
      expect(result.contents.get(String(id))?.equals(resource(id))).toBe(true);
    expect(result.contents.get("150")?.equals(resource(101))).toBe(true);
  });

  it("names each resource's codec and the brotli size it declares", async () => {
    const graph = await inventoryArtifact(await write(chromiumPak()));
    const metadata = (path: string) =>
      graph.occurrences.find((row) => row.logical_path === path)
        ?.format_metadata;
    expect(metadata("205")).toEqual({
      kind: "chromium-pak-entry",
      resource_id: 205,
      resource_index: 1,
      alias_of: null,
      compression: "brotli",
      declared_uncompressed_bytes: 0x1234,
    });
    expect(metadata("307")).toMatchObject({ compression: "gzip" });
    expect(metadata("101")).toMatchObject({ compression: null });
    expect(metadata("150")).toEqual({
      kind: "chromium-pak-entry",
      resource_id: 150,
      resource_index: 0,
      alias_of: 101,
      compression: null,
      declared_uncompressed_bytes: null,
    });
  });

  it("extracts every resource with its exact bytes", async () => {
    const pak = chromiumPak();
    const path = await write(pak);
    const snapshot = await scanCanonicalArtifactInventory(path);
    const output = join(await createTestTempDirectory("rea-pak-out-"), "out");
    const extracted = await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "chromium-pak",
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
      "101",
      "150",
      "205",
      "307",
      "409",
    ]);
    expect((await readFile(join(output, "205"))).equals(resource(205))).toBe(
      true,
    );
    expect((await readFile(join(output, "150"))).equals(resource(101))).toBe(
      true,
    );
  });

  it("classifies by layout, ignoring the name", async () => {
    const pak = chromiumPak();
    expect(classifyArtifactBytesAtPath("en-US.pak", pak)).toEqual({
      kind: "container",
      format: "chromium-pak",
    });
    expect(
      await parseBinaryTarget(await write(pak, "resources.bin")),
    ).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "chromium-pak" },
    });
  });

  it("inventories trailing bytes and a repeated ID as unknown coverage", async () => {
    const pak = chromiumPak({
      resources: [
        [7, Buffer.from("first")],
        [7, Buffer.from("second")],
      ],
      aliases: [],
      trailing: Buffer.from("tail"),
    });
    const graph = await inventoryArtifact(await write(pak));
    expect(graph.manifest.root_format).toBe("chromium-pak");
    expect(graph.manifest.root_sha256).toBe(
      createHash("sha256").update(pak).digest("hex"),
    );
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences
        .filter((row) => row.logical_path === "7")
        .map((row) => row.format_metadata),
    ).toMatchObject([{ resource_index: 0 }, { resource_index: 1 }]);
  });

  it("refuses to extract two members that share an ID's path", async () => {
    const pak = chromiumPak({ aliases: [[101, 1]] });
    const path = await write(pak);
    const snapshot = await scanCanonicalArtifactInventory(path);
    expect(snapshot.coverage.status).toBe("unknown");
    await expect(
      materializeArtifactInventory(
        {
          inputPath: path,
          inputFormat: "chromium-pak",
          outputRoot: join(
            await createTestTempDirectory("rea-pak-dup-"),
            "out",
          ),
          occurrenceIds: snapshot.occurrences
            .filter((row) => row.logical_path !== ".")
            .map((row) => row.occurrence_id),
          environment: process.env,
          integrityPolicy: "fail",
        },
        path,
        snapshot,
      ),
    ).rejects.toThrow(/path collision: "101"/u);
  });

  it("refuses tables cut short with the offset where the file ends", async () => {
    const pak = chromiumPak().subarray(0, 20);
    await expect(
      readArtifactEntries(new ChromiumPakArtifactReader(await write(pak))),
    ).rejects.toMatchObject({
      reason: "truncated",
      parseFailure: { kind: "truncated", format: "chromium-pak", offset: 20 },
    });
    expect(await parseBinaryTarget(await write(pak))).toMatchObject({
      ok: false,
      error: { constraint: "file_format_rejected" },
    });
  });

  it("charges every resource and alias against artifact_limits.expanded_bytes", async () => {
    const pak = chromiumPak();
    const reader = new ChromiumPakArtifactReader(
      await write(pak),
      undefined,
      16,
    );
    const stored = CHROMIUM_PAK_FIXTURE_RESOURCES.reduce(
      (sum, [, bytes]) => sum + bytes.length,
      0,
    );
    try {
      await expect(async () => {
        for await (const entry of reader.entries()) void entry;
      }).rejects.toMatchObject({
        reason: "limit",
        readerLimit: {
          parameter: "artifact_limits.expanded_bytes",
          effective_value: 16,
          required_value: stored + resource(101).length,
        },
      });
    } finally {
      await reader.close();
    }
  });
});
