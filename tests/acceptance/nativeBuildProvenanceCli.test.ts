import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  armAttributesSection,
  elfProvenanceFixture,
  peProvenanceFixture,
} from "../../src/native/provenance/NativeBuildProvenance.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { cliTest } from "../support/cli/cliFixture.js";

const contract = () => toolContract("inspect_native_build_provenance");

cliTest(
  "reads ELF and PE build provenance through the CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-build-provenance-cli-");
    const call = await cli.sharedMcpCall!();
    const elfPath = join(root, "firmware");
    const elfBytes = elfProvenanceFixture([
      {
        name: ".comment",
        type: 1,
        data: Buffer.from("\0GCC: (Buildroot 2017.08) 4.9.4\0", "latin1"),
      },
      {
        name: ".ARM.attributes",
        type: 0x70000003,
        data: armAttributesSection([
          { tag: 5, text: "Cortex-A9" },
          { tag: 28, number: 1 },
        ]),
      },
      {
        name: ".rodata",
        type: 1,
        data: Buffer.from(
          "inflate 1.2.11 Copyright 1995-2017 Mark Adler \0",
          "latin1",
        ),
      },
    ]);
    await writeFile(elfPath, elfBytes);
    const elfResult = await cli.run({
      arguments: ["inspect-native-build-provenance", "firmware", "--json"],
      cwd: root,
    });
    expect(elfResult.exitCode, elfResult.stderr).toBe(0);
    const elfResponse = await call("inspect_native_build_provenance", {
      path: elfPath,
    });
    expect(elfResponse.isError).not.toBe(true);
    for (const value of [elfResult.json, elfResponse.structuredContent]) {
      const evidence = contract().outputSchema.parse(value);
      expect(evidence.confidence).toBe("derived");
      const report = evidence.normalized_result;
      expect(report.format).toBe("elf");
      expect(
        report.findings.map((row) => [row.name, row.version ?? row.value]),
      ).toEqual([
        ["GCC", "4.9.4"],
        ["Tag_CPU_name", "Cortex-A9"],
        ["Tag_ABI_VFP_args", "1"],
        ["zlib", "1.2.11"],
      ]);
    }
    expect(contract().outputSchema.parse(elfResult.json).subject).toMatchObject(
      { local_path: elfPath },
    );
    expect((await readFile(elfPath)).equals(elfBytes)).toBe(true);

    const pePath = join(root, "app.exe");
    const peBytes = peProvenanceFixture({
      rich: [{ product: 0x0104, build: 33145, count: 3 }],
    });
    await writeFile(pePath, peBytes);
    const peResult = await cli.run({
      arguments: ["inspect-native-build-provenance", pePath, "--json"],
    });
    expect(peResult.exitCode, peResult.stderr).toBe(0);
    const peReport = contract().outputSchema.parse(
      peResult.json,
    ).normalized_result;
    expect(peReport.findings.map((row) => row.value)).toEqual([
      "14.38",
      "product_id=0x0104 build=33145 count=3",
    ]);
    expect((await readFile(pePath)).equals(peBytes)).toBe(true);

    const foreign = join(root, "notes.txt");
    await writeFile(foreign, Buffer.from("not a binary"));
    const rejected = await cli.run({
      arguments: ["inspect-native-build-provenance", foreign, "--json"],
    });
    expect(rejected.exitCode).toBe(1);
    expect(rejected.json).toMatchObject({
      details: { operation: "inspect_native_build_provenance" },
    });
    const response = await call("inspect_native_build_provenance", {
      path: foreign,
    });
    expect(response.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(response).error,
      rejected.json,
      "inspect_native_build_provenance",
    );
  },
  60_000,
);
