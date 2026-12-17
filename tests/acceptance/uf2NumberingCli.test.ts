import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { readArtifactInspection } from "../support/cli/artifactInspection.js";
import { cliTest } from "../support/cli/cliFixture.js";
import { readTemporaryArtifactExtraction } from "../support/cli/artifactExtraction.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  RP2040_FAMILY,
  RP2350_ARM_S_FAMILY,
  patternBytes,
  uf2Block,
  uf2File,
  uf2Image,
} from "../../src/domain/firmware/uf2.fixture.js";

import {
  UF2_MEMBERSHIP_WARNING,
  uf2SequenceWarning,
} from "../../src/domain/firmware/uf2.js";
const RP2040_APP = patternBytes(300, 1);
const RP2350_APP = patternBytes(300, 2);
const FLASH = Uint8Array.from([1, 2, 3, 4]);

const cases = [
  {
    name: "universal.uf2",
    numberingWarning: null,
    bytes: uf2File([
      ...uf2Image(RP2040_FAMILY, 0x1000_0000, RP2040_APP),
      ...uf2Image(RP2350_ARM_S_FAMILY, 0x1000_0000, RP2350_APP, 128),
    ]),
    root: {
      kind: "uf2",
      family_count: 2,
      numbering_group_count: 2,
      block_count: 5,
      region_count: 2,
    },
    regions: {
      "family-0xe48bff56/0x10000000-0x1000012b.bin": RP2040_APP,
      "family-0xe48bff59/0x10000000-0x1000012b.bin": RP2350_APP,
    },
  },
  {
    name: "reuse.uf2",
    numberingWarning: UF2_MEMBERSHIP_WARNING,
    bytes: uf2File(
      [0, 0, 1, 1].map((blockNo, index) =>
        uf2Block({
          address: 0x0800_0000 + index,
          payload: [index + 1],
          blockNo,
          numBlocks: 2,
        }),
      ),
    ),
    root: {
      kind: "uf2",
      repeated_block_count: 2,
      ambiguous_numbering_group_count: 0,
      region_count: 1,
    },
    regions: { "no-family/0x08000000-0x08000003.bin": FLASH },
  },
  {
    name: "different-counts.uf2",
    numberingWarning: uf2SequenceWarning(
      null,
      { address: 0x0800_0003, declared: 2 },
      1,
      0x0800_0000,
    ),
    bytes: uf2File([
      uf2Block({
        address: 0x0800_0003,
        payload: [4],
        blockNo: 1,
        numBlocks: 2,
      }),
      uf2Block({
        address: 0x0800_0000,
        payload: [1, 2],
        blockNo: 0,
        numBlocks: 1,
      }),
      uf2Block({
        address: 0x0800_0002,
        payload: [3],
        blockNo: 0,
        numBlocks: 2,
      }),
    ]),
    root: {
      kind: "uf2",
      numbering_group_count: 2,
      repeated_block_count: 0,
      region_count: 1,
    },
    regions: { "no-family/0x08000000-0x08000003.bin": FLASH },
  },
] as const;

cliTest.for(cases)(
  "reports numbering uncertainty for $name through inspection and extraction",
  async ({ name, bytes, root, regions, numberingWarning }, { cli }) => {
    const directory = await createTestTempDirectory("rea-firmware-cli-");
    const source = join(directory, name);
    await writeFile(source, bytes);
    const inspected = await cli.run({
      arguments: ["inspect-artifact", source, "--json"],
    });
    const { inspection, graph } = readArtifactInspection(inspected);
    expect(graph.coverage.status).toBe("complete");
    expect(
      graph.occurrences.find((row) => row.logical_path === ".")
        ?.format_metadata,
    ).toMatchObject(root);
    const extracted = await cli.run({
      arguments: ["extract-artifact", source, "--json"],
      environment: { TMPDIR: directory, TMP: directory, TEMP: directory },
    });
    const result = readTemporaryArtifactExtraction(extracted);
    expect(result.containment_verified).toBe(true);
    for (const { limitations } of [inspection, result]) {
      if (numberingWarning === null) {
        expect(limitations).not.toContain(UF2_MEMBERSHIP_WARNING);
        expect(limitations).not.toContain(
          uf2SequenceWarning(
            RP2350_ARM_S_FAMILY,
            { address: 0x1000_0000, declared: 2 },
            3,
            0x1000_0000,
          ),
        );
      } else expect(limitations).toContain(numberingWarning);
    }
    for (const [path, expected] of Object.entries(regions))
      expect(
        Buffer.compare(
          await readFile(join(result.output_root, path)),
          expected,
        ),
      ).toBe(0);
  },
);
