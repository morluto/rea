import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { psxExe } from "../../src/domain/psxExe.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks packaged exit codes and original text offsets. MCP checks the converted executable and archive lifecycle schemas and the header-only Evidence projection.
cliTest(
  "keeps the PS-X EXE artifact ranges and recommends native inspection",
  async ({ cli }) => {
    const directory = await createTestTempDirectory("rea-psx-cli-");
    const path = join(directory, "synthetic.psx");
    await writeFile(path, psxExe());
    const result = await cli.run({
      arguments: ["inspect-artifact", path, "--detail", "complete", "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.json).toMatchObject({
      subject: { identity: { format: "psx-exe", architecture: null } },
      normalized_result: {
        subject: { root_format: "psx-exe" },
        substeps: expect.arrayContaining([
          expect.objectContaining({
            evidence: expect.objectContaining({
              normalized_result: expect.objectContaining({
                occurrences: expect.arrayContaining([
                  expect.objectContaining({
                    logical_path: "text.bin",
                    source_location: { offset: 0x800, length: 0x1000 },
                  }),
                ]),
              }),
            }),
          }),
        ]),
        next_probes: expect.arrayContaining([
          expect.objectContaining({
            operation: "open_binary",
            authority: "native-analysis-provider",
          }),
        ]),
      },
    });
    const headerOnly = join(directory, "header-only.psx");
    await writeFile(headerOnly, psxExe({ textBytes: 0, textSize: 0x1000 }));
    const partial = await cli.run({
      arguments: [
        "inspect-artifact",
        headerOnly,
        "--detail",
        "complete",
        "--json",
      ],
    });
    expect(partial.exitCode, partial.stderr).toBe(0);
    expect(partial.json).toMatchObject({
      subject: { identity: { format: "psx-exe", architecture: null } },
      normalized_result: {
        subject: { root_format: "psx-exe" },
        next_probes: [],
      },
    });
    const refusal = await cli.run({
      arguments: ["inspect", headerOnly, "--json"],
    });
    expect(refusal.exitCode).not.toBe(0);
    expect(refusal.json).toMatchObject({
      details: { constraint: "file_format_rejected" },
      remediation: { action: expect.stringContaining("inspect_artifact") },
    });
  },
);
