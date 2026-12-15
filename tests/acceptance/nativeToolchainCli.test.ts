import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { BINARY_DIAGNOSTICS_TOOL_CONTRACTS } from "../../src/contracts/native/binaryDiagnosticsToolContracts.js";
import { elfImage } from "../../src/native/dwarf/DwarfUnits.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const nativeToolchainContract = contractNamed(
  BINARY_DIAGNOSTICS_TOOL_CONTRACTS,
  "identify_native_toolchain",
);

const strings = (...values: readonly string[]): Buffer =>
  Buffer.from(`\0${values.join("\0")}\0`, "latin1");

cliTest("identifies a toolchain through the public CLI", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-native-toolchain-cli-");
  const path = join(root, "program");
  await writeFile(
    path,
    elfImage({
      type: 2,
      sections: [
        {
          name: ".rodata",
          body: strings("OCAMLRUNPARAM", "The OCaml runtime, version 5.2.0"),
        },
      ],
    }),
  );
  const result = await cli.run({
    arguments: ["identify-native-toolchain", path, "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = nativeToolchainContract.outputSchema.parse(result.json);
  expect(evidence.normalized_result.verdict).toMatchObject({
    status: "identified",
    language: "ocaml",
    confidence: "high",
    version: "5.2.0",
  });
  expect(evidence.normalized_result.coverage.status).toBe("complete");
  expect(evidence.parameters).toEqual({ path });
  expect(evidence.subject?.identity).toMatchObject({ format: "elf" });
});

cliTest("reports unknown for an image without markers", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-native-toolchain-cli-none-");
  await writeFile(join(root, "plain"), elfImage());
  const result = await cli.run({
    arguments: ["identify-native-toolchain", "plain", "--json"],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = nativeToolchainContract.outputSchema.parse(result.json);
  expect(evidence.normalized_result.verdict).toMatchObject({
    status: "unknown",
    unknown_reason: "no_markers",
  });
  expect(evidence.subject?.local_path).toBe(join(root, "plain"));
});
