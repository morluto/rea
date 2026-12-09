import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";

import { describe, expect, it } from "vitest";

import { classifyArtifactBytesAtPath } from "../../tests/fixtures/artifactClassification.js";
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
  buildPspPbpFixture,
  defaultParamSfoFixture,
  encryptedPrxStubFixture,
  minimalPspElfFixture,
  syntheticIconBytes,
} from "../domain/pspPbp.fixture.js";
import type {
  ArtifactEntry,
  ArtifactReaderTraversal,
} from "../resources/index.js";
import { PspPbpArtifactReader } from "./PspPbpArtifactReader.js";

const digest = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

const write = (bytes: Buffer, name = "EBOOT.PBP"): Promise<string> =>
  createTestTempFile("rea-psp-pbp-", name, bytes);

const read = async (bytes: Buffer, name = "EBOOT.PBP") => {
  const reader = new PspPbpArtifactReader(await write(bytes, name));
  const coverage: ArtifactReaderTraversal[] = [];
  const entries: ArtifactEntry[] = [];
  try {
    for await (const entry of reader.entries(undefined, {
      onCoverage: (value) => coverage.push(value),
    }))
      entries.push(entry);
    const contents = new Map<string, Buffer>();
    for (const entry of entries) {
      if (!entry.encrypted)
        contents.set(entry.path, await buffer(await reader.open(entry)));
    }
    return { entries, coverage, contents, metadata: reader.formatMetadata() };
  } finally {
    await reader.close();
  }
};

describe("Sony PSP PBP artifact reader", () => {
  it("lists non-empty slots, decodes PARAM.SFO, and serves byte-identical sections", async () => {
    const sfo = defaultParamSfoFixture();
    const icon = syntheticIconBytes();
    const elf = minimalPspElfFixture();
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": sfo,
        "ICON0.PNG": icon,
        "DATA.PSP": elf,
      },
    });

    const result = await read(pbp);
    expect(result.coverage).toEqual([{ status: "complete", limitations: [] }]);
    expect(result.entries.map((entry) => entry.path)).toEqual([
      "PARAM.SFO",
      "ICON0.PNG",
      "DATA.PSP",
    ]);
    expect(result.entries.map((entry) => entry.formatMetadata)).toEqual([
      {
        kind: "psp-pbp-entry",
        slot: "PARAM.SFO",
        slot_index: 0,
        offset: 40,
        length: sfo.length,
      },
      {
        kind: "psp-pbp-entry",
        slot: "ICON0.PNG",
        slot_index: 1,
        offset: 40 + sfo.length,
        length: icon.length,
      },
      {
        kind: "psp-pbp-entry",
        slot: "DATA.PSP",
        slot_index: 6,
        offset: 40 + sfo.length + icon.length,
        length: elf.length,
      },
    ]);
    expect(result.metadata).toMatchObject({
      kind: "psp-pbp",
      version_major: 1,
      version_minor: 0,
      data_psp_kind: "elf",
      data_psp_encrypted: false,
      param_sfo: {
        title: "Synthetic Homebrew Demo",
        disc_id: "UCJS10041",
        psp_system_ver: "6.61",
      },
    });
    expect(result.contents.get("PARAM.SFO")?.equals(sfo)).toBe(true);
    expect(result.contents.get("ICON0.PNG")?.equals(icon)).toBe(true);
    expect(result.contents.get("DATA.PSP")?.equals(elf)).toBe(true);
  });

  it("classifies a PBP container independent of its filename", async () => {
    const pbp = buildPspPbpFixture();
    expect(classifyArtifactBytesAtPath("payload.bin", pbp)).toEqual({
      kind: "container",
      format: "psp-pbp",
    });
    expect(
      await parseBinaryTarget(await write(pbp, "payload.bin")),
    ).toMatchObject({
      ok: true,
      value: { kind: "archive", format: "psp-pbp" },
    });
  });

  it("inventories and extracts DATA.PSP byte-identically for an ELF payload", async () => {
    const elf = minimalPspElfFixture();
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": defaultParamSfoFixture(),
        "DATA.PSP": elf,
      },
    });
    const path = await write(pbp, "EBOOT.PBP");
    const graph = await inventoryArtifact(path);
    expect(graph.manifest.root_format).toBe("psp-pbp");
    expect(graph.manifest.root_sha256).toBe(digest(pbp));
    expect(graph.coverage.status).toBe("complete");

    const dataPsp = graph.occurrences.find(
      (row) => row.logical_path === "DATA.PSP",
    );
    expect(dataPsp).toMatchObject({
      hash_status: "verified",
      encrypted: false,
      format_metadata: {
        kind: "psp-pbp-entry",
        slot: "DATA.PSP",
        slot_index: 6,
      },
    });
    expect(
      graph.nodes.find((node) => node.artifact_id === dataPsp?.artifact_id)
        ?.sha256,
    ).toBe(digest(elf));

    const snapshot = await scanCanonicalArtifactInventory(path);
    const selected = snapshot.occurrences
      .filter((row) => row.logical_path === "DATA.PSP")
      .map((row) => row.occurrence_id);
    const output = join(await createTestTempDirectory("rea-psp-out-"), "out");
    const extracted = await materializeArtifactInventory(
      {
        inputPath: path,
        inputFormat: "psp-pbp",
        outputRoot: output,
        occurrenceIds: selected,
        environment: process.env,
        integrityPolicy: "fail",
      },
      path,
      snapshot,
    );
    expect(
      extracted.artifacts.map((artifact) => artifact.relative_path),
    ).toEqual(["DATA.PSP"]);
    expect((await readFile(join(output, "DATA.PSP"))).equals(elf)).toBe(true);
  });

  it("marks ~PSP encrypted DATA.PSP as encrypted, refuses open, and keeps PARAM.SFO extractable", async () => {
    const sfo = defaultParamSfoFixture();
    const prx = encryptedPrxStubFixture();
    const pbp = buildPspPbpFixture({
      sections: {
        "PARAM.SFO": sfo,
        "DATA.PSP": prx,
      },
    });
    const path = await write(pbp, "RETAIL.PBP");
    const reader = new PspPbpArtifactReader(path);
    try {
      const entries: ArtifactEntry[] = [];
      const coverage: ArtifactReaderTraversal[] = [];
      for await (const entry of reader.entries(undefined, {
        onCoverage: (value) => coverage.push(value),
      }))
        entries.push(entry);

      expect(reader.formatMetadata()).toMatchObject({
        data_psp_kind: "encrypted-prx",
        data_psp_encrypted: true,
        data_psp_magic_hex: "7e505350",
      });
      expect(coverage[0]).toMatchObject({
        status: "unknown",
        limitations: [expect.stringContaining("~PSP encrypted PRX")],
      });
      const dataPspEntry = entries.find((entry) => entry.path === "DATA.PSP");
      const sfoEntry = entries.find((entry) => entry.path === "PARAM.SFO");
      expect(dataPspEntry).toMatchObject({
        encrypted: true,
        declaredSize: prx.length,
      });
      await expect(reader.open(dataPspEntry!)).rejects.toMatchObject({
        reason: "unavailable",
      });
      expect((await buffer(await reader.open(sfoEntry!))).equals(sfo)).toBe(
        true,
      );
    } finally {
      await reader.close();
    }
  });
});
