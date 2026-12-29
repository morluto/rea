import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { uf2Block, uf2File } from "../../src/domain/firmware/uf2.fixture.js";
import { uf2SequenceWarning } from "../../src/domain/firmware/uf2.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest(
  "reports UF2 blocks that declare different counts through inspection and extraction",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-firmware-cli-");
    const source = join(directory, "different-counts.uf2");
    const base = 0x0800_0000;
    await writeFile(
      source,
      uf2File([
        uf2Block({ address: base + 3, payload: [4], blockNo: 1, numBlocks: 2 }),
        uf2Block({ address: base, payload: [1, 2], blockNo: 0, numBlocks: 1 }),
        uf2Block({ address: base + 2, payload: [3], blockNo: 0, numBlocks: 2 }),
      ]),
    );
    const { inspection, graph } = readArtifactInspection(
      await cli.run({ arguments: ["inspect-artifact", source, "--json"] }),
    );
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject({
      kind: "uf2",
      numbering_group_count: 2,
      repeated_block_count: 0,
      region_count: 1,
    });
    const extraction = readTemporaryArtifactExtraction(
      await cli.run({
        arguments: ["extract-artifact", source, "--json"],
        environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
      }),
    );
    expect(extraction.containment_verified).toBe(true);
    for (const { limitations } of [inspection, extraction])
      expect(limitations).toContain(
        uf2SequenceWarning(null, { address: base + 3, declared: 2 }, 1, base),
      );
    expect([
      ...(await readFile(
        join(extraction.output_root, "no-family/0x08000000-0x08000003.bin"),
      )),
    ]).toEqual([1, 2, 3, 4]);
  },
);
