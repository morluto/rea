import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  MIXED_ANDROID_SPARSE_EXPANDED,
  buildAndroidSparseImage,
  mixedAndroidSparseImage,
  oneBlockFillAndroidSparseImage,
} from "../../src/domain/firmware/androidSparseImage.fixture.js";

// distinct-adapter: CLI checks exit codes and --artifact-limits. MCP retries in one open session.
cliTest(
  "reports unknown coverage for trailing bytes and extracts only the first sparse image",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-sparse-cli-");
    const source = join(root, "system.img");
    const trailing = oneBlockFillAndroidSparseImage(1);
    const bytes = Buffer.concat([mixedAndroidSparseImage(), trailing]);
    await writeFile(source, bytes);

    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { graph } = readArtifactInspection(inspected);
    expect(graph.manifest.root_format).toBe("android-sparse-image");
    expect(graph.coverage.status).toBe("unknown");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "android-sparse-image",
      trailing_bytes: trailing.length,
    });
    expect((await readFile(source)).equals(bytes)).toBe(true);

    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: root, TMP: root, TEMP: root },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    expect(result.coverage.status).toBe("unknown");
    expect(
      (await readFile(join(result.output_root, "image.raw"))).equals(
        MIXED_ANDROID_SPARSE_EXPANDED,
      ),
    ).toBe(true);
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);

cliTest(
  "refuses a sparse image whose chunks do not add up to total_blks",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-sparse-cli-bad-");
    const source = join(root, "system.img");
    await writeFile(
      source,
      buildAndroidSparseImage({
        blockSize: 4,
        totalBlocks: 3,
        chunks: [{ type: "dont-care", blocks: 2 }],
      }),
    );
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    expect(inspected.exitCode).toBe(1);
    expect(inspected.json).toMatchObject({
      code: "unsupported_target",
      details: {
        format: "android-sparse-image",
        failure_kind: "malformed",
        field: "total_blks",
      },
    });
  },
);

cliTest(
  "reports truncated sparse headers and chunks with available and required byte extents",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-sparse-cli-short-");
    const cases = [
      {
        name: "header",
        bytes: mixedAndroidSparseImage().subarray(0, 20),
        offset: 0,
        field: "sparse_header",
        available: 20,
        required: 28,
      },
      {
        name: "chunk",
        bytes: mixedAndroidSparseImage().subarray(0, 78),
        offset: 72,
        field: "chunk_header",
        available: 6,
        required: 12,
      },
    ] as const;
    for (const { name, bytes, offset, field, available, required } of cases) {
      const source = join(root, `${name}.img`);
      await writeFile(source, bytes);
      const reply = await cli.run({
        arguments: ["inspect-artifact", source, "--json"],
      });
      expect(reply.exitCode, reply.stdout + reply.stderr).toBe(1);
      expect(reply.json).toMatchObject({
        code: "unsupported_target",
        category: "unsupported_target",
        retry_class: "never",
        details: {
          operation: "inspect_artifact",
          path: source,
          failure_kind: "truncated",
          format: "android-sparse-image",
          offset,
          field,
          available_bytes: available,
          required_bytes: required,
        },
      });
    }
  },
);

cliTest(
  "rejects an over-budget chunk table and retries with raised --artifact-limits",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-android-sparse-cli-");
    const source = join(root, "system.img");
    const bytes = mixedAndroidSparseImage();
    await writeFile(source, bytes);
    const command = ["inspect-artifact", source, "--json"];
    const refused = await cli.run({
      arguments: [
        ...command,
        "--artifact-limits",
        '{"android_sparse_image":{"chunk_count":3}}',
      ],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        reader_limit: {
          parameter: "artifact_limits.android_sparse_image.chunk_count",
          effective_value: 3,
          required_value: 4,
          can_increase: true,
          update_mode: "parameter",
        },
      },
    });
    const recovered = await cli.run({
      arguments: [
        ...command,
        "--artifact-limits",
        '{"android_sparse_image":{"chunk_count":4}}',
      ],
    });
    const { graph: inventory } = readArtifactInspection(recovered);
    expect(inventory.coverage.status).toBe("complete");
    expect(inventory.effective_limits).toMatchObject({
      android_sparse_image: { chunk_count: 4 },
    });
    expect(
      inventory.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({ total_chunks: 4 });
    expect((await readFile(source)).equals(bytes)).toBe(true);
  },
);
