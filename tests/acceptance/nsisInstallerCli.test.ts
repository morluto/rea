import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import {
  LZMA_STREAM,
  nsisCompressedBlock,
  nsisInstallerImage,
} from "../../src/native/pe/NsisInstaller.fixture.js";
import { peOverlayImage } from "../../src/native/pe/PeOverlay.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const nsisContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "inspect_nsis_installer",
);

cliTest("reports an NSIS first header through the CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-nsis-cli-");
  const path = join(root, "setup.exe");
  const bytes = nsisInstallerImage({
    flags: 0x1,
    stream: nsisCompressedBlock(LZMA_STREAM),
  });
  await writeFile(path, bytes);
  const result = await cli.run({
    arguments: ["inspect-nsis-installer", "setup.exe", "--json"],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const report = nsisContract.outputSchema.parse(result.json).normalized_result;
  expect(report).toMatchObject({
    first_header_offset: 0x400,
    uninstaller: true,
    data_end: bytes.length,
    header_block: {
      layout: "non_solid",
      compressed: true,
      compression: "lzma",
    },
  });
});

cliTest("refuses a PE image that is not an NSIS installer", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-nsis-cli-plain-");
  const path = join(root, "plain.exe");
  await writeFile(path, peOverlayImage());
  const result = await cli.run({
    arguments: ["inspect-nsis-installer", path, "--json"],
  });
  expect(result.exitCode).toBe(1);
  expect(result.json).toMatchObject({
    details: { operation: "inspect_nsis_installer" },
  });
});
