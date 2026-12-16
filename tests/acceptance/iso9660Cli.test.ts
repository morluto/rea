import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { pe } from "../../src/domain/binaryTarget.fixture.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { artifactExtractionResultSchema } from "../../src/domain/artifactGraph.js";
import { buildIso9660Image } from "../../src/domain/iso9660/iso9660.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { readArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { evidenceResult } from "../support/mcp/toolResult.js";
import { sha256 } from "../support/sha256.js";

cliTest(
  "inspects and extracts a Joliet ISO 9660 image through the compiled CLI",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-iso9660-cli-");
    const setup = pe(0x14c);
    const readme = Buffer.concat([
      Buffer.alloc(128 * 1024, 0x41),
      Buffer.from("installer readme\n"),
    ]);
    const source = join(root, "installer.iso");
    const { bytes } = buildIso9660Image({
      joliet: true,
      elTorito: true,
      volumeIdentifier: "INSTALLER",
      files: [
        {
          path: "README.TXT",
          bytes: readme,
          extents: [128 * 1024, 17],
          fragmented: true,
        },
        {
          path: "bin/setup.exe",
          bytes: setup,
          primaryIdentifier: "SETUP.EXE;1",
        },
      ],
    });
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("iso9660");
    // Joliet names are walked; the primary tree is not, so coverage is open.
    expect(graph.coverage.status).toBe("unknown");
    expect(graph.limitations.join(" ")).toContain("The primary directory tree");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "iso9660",
      volume_identifier: "INSTALLER",
      joliet_level: 3,
      name_source: "joliet",
      el_torito_boot_record: true,
      file_count: 2,
      directory_count: 1,
    });
    expect(
      graph.occurrences.find((row) => row.logical_path === "bin/setup.exe"),
    ).toMatchObject({ artifact_format: "pe", hash_status: "verified" });
    expect(
      graph.occurrences.find((row) => row.logical_path === "README.TXT"),
    ).toMatchObject({
      hash_status: "verified",
      source_location: { length: 128 * 1024 },
      format_metadata: { extent_layout: "fragmented", extent_count: 2 },
    });
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    const result = readArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    expect(
      sha256(await readFile(join(result.output_root, "bin/setup.exe"))),
    ).toBe(sha256(setup));
    expect(sha256(await readFile(join(result.output_root, "README.TXT")))).toBe(
      sha256(readme),
    );
    expect((await readFile(source)).equals(bytes)).toBe(true);

    // The packaged MCP adapter inspects the same installer image and reports
    // the same volume and entry facts.
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path: source });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    expect(opened.structuredContent).toMatchObject({
      result: { kind: "archive", format: "iso9660" },
    });
    const reply = await call("inspect_artifact", {});
    const inspection = evidenceResult(reply, artifactInspectionResultSchema);
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    expect(inventory.manifest.root_format).toBe("iso9660");
    expect(inventory.coverage.status).toBe("unknown");
    const cliRootMetadata = graph.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    const mcpRootMetadata = inventory.occurrences.find(
      (row) => row.logical_path === ".",
    )?.format_metadata;
    expect(cliRootMetadata).toBeDefined();
    expect(mcpRootMetadata).toEqual(cliRootMetadata);
    expect(
      inventory.occurrences.find((row) => row.logical_path === "bin/setup.exe"),
    ).toMatchObject({
      artifact_format: "pe",
      hash_status: "verified",
    });
    expect(
      inventory.occurrences.find((row) => row.logical_path === "README.TXT"),
    ).toMatchObject({
      hash_status: "verified",
      source_location: { length: 128 * 1024 },
      format_metadata: { extent_layout: "fragmented", extent_count: 2 },
    });
    await call("close_binary", {});
  },
);

cliTest(
  "retains ISO 9660 volume and entry facts through packaged MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-iso9660-mcp-");
    const path = join(root, "media.iso");
    const payload = Buffer.from("payload-bytes");
    const units = Buffer.from("interleaved-bytes");
    const { bytes, layout } = buildIso9660Image({
      joliet: true,
      files: [
        { path: "data/payload.bin", bytes: payload },
        { path: "units.bin", bytes: units, interleaved: true },
      ],
    });
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened)).not.toBe(true);
    expect(opened.structuredContent).toMatchObject({
      result: { kind: "archive", format: "iso9660", architecture: null },
    });
    const reply = await call("inspect_artifact", {});
    const inspection = evidenceResult(reply, artifactInspectionResultSchema);
    const inventory = inspection.substeps[0]!.evidence.normalized_result;
    // Joliet names are walked; the primary tree is not, so coverage is open.
    expect(inventory.coverage.status).toBe("unknown");
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: "data/payload.bin",
        source_location: {
          offset: layout.fileOffsets.get("data/payload.bin"),
          length: payload.length,
        },
        format_metadata: expect.objectContaining({
          kind: "iso9660-entry",
          identifier: "payload.bin;1",
          extent_layout: "contiguous",
        }),
      }),
    );
    expect(inventory.occurrences).toContainEqual(
      expect.objectContaining({
        logical_path: "units.bin",
        hash_status: "unavailable",
        format_metadata: expect.objectContaining({
          extent_layout: "interleaved",
        }),
      }),
    );
    expect(inventory.nodes).toContainEqual(
      expect.objectContaining({
        sha256: createHash("sha256").update(payload).digest("hex"),
      }),
    );
    // A whole-image extraction cannot materialize the interleaved file.
    const { error } = parseMcpToolError(await call("extract_artifact", {}));
    expect(error).toMatchObject({
      details: { operation: "extract_artifact", reason: "unavailable" },
    });
    const payloadOccurrence = inventory.occurrences.find(
      (row: { logical_path: string }) =>
        row.logical_path === "data/payload.bin",
    )!;
    const extracted = await call("extract_artifact", {
      occurrence_ids: [payloadOccurrence.occurrence_id],
    });
    const result = evidenceResult(extracted, artifactExtractionResultSchema);
    const outputRoot: string = result.output_root;
    try {
      expect(result.containment_verified).toBe(true);
      expect(
        (await readFile(join(outputRoot, "data/payload.bin"))).equals(payload),
      ).toBe(true);
      expect((await readFile(path)).equals(bytes)).toBe(true);
    } finally {
      await rm(outputRoot, { recursive: true, force: true });
    }
    await call("close_binary", {});
  },
);

cliTest(
  "opens ISO 9660 content named like a Hopper database as an archive",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-iso9660-mcp-hop-");
    const path = join(root, "installer.hop");
    await writeFile(
      path,
      buildIso9660Image({
        files: [{ path: "README.TXT", bytes: Buffer.from("readme") }],
      }).bytes,
    );
    const call = await cli.sharedMcpCall!();
    const opened = await call("open_binary", { path });
    expect(opened.isError, JSON.stringify(opened.content)).not.toBe(true);
    expect(opened.structuredContent).toMatchObject({
      result: { kind: "archive", format: "iso9660" },
    });
    const reply = await call("inspect_artifact", {});
    const inspection = evidenceResult(reply, artifactInspectionResultSchema);
    expect(
      inspection.substeps[0]!.evidence.normalized_result.occurrences,
    ).toContainEqual(expect.objectContaining({ logical_path: "README.TXT" }));
    await call("close_binary", {});
  },
);
