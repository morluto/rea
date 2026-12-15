import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { FLOSS_TOOL_CONTRACTS } from "../../src/contracts/floss/flossToolContracts.js";
import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";
import { flossStringsSchema } from "../../src/domain/floss/flossStrings.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import {
  FLOSS_STUB_SAMPLE,
  writeFlossStub,
} from "../fixtures/floss/flossStub.js";
import { cliTest } from "../support/cli/cliFixture.js";

// distinct-adapter: CLI checks relative paths, flag mapping to FLOSS arguments and exit codes. MCP checks tool annotations and decoded-string Evidence.

const completeFlossEvidenceSchema = contractNamed(
  FLOSS_TOOL_CONTRACTS,
  "inspect_floss_strings",
).outputSchema.safeExtend({ normalized_result: flossStringsSchema });
const posixCliTest = cliTest.skipIf(process.platform === "win32");

const workspace = async () => {
  const root = await createTestTempDirectory("rea-floss-cli-");
  const command = await writeFlossStub(root);
  await writeFile(join(root, "sample.exe"), FLOSS_STUB_SAMPLE);
  return { root, command };
};

posixCliTest(
  "recovers strings from a relative file through inspect-floss-strings",
  async ({ cli }) => {
    const { root, command } = await workspace();
    const output = await cli.run({
      arguments: ["inspect-floss-strings", "./sample.exe", "--format", "json"],
      cwd: root,
      environment: { REA_FLOSS_COMMAND: command, FLOSS_STUB_MODE: "strings" },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeFlossEvidenceSchema.parse(output.json);
    expect(isAbsolute(evidence.normalized_result.artifact.path)).toBe(true);
    expect(evidence.normalized_result.artifact.path).toMatch(/sample\.exe$/u);
    expect(evidence.normalized_result.floss.version).toBe("3.1.1");
    expect(
      evidence.normalized_result.strings.map(({ string }) => string),
    ).toEqual(["kernel32.dll", "VirtualAlloc", "http://example.invalid/c2"]);
  },
);

posixCliTest(
  "passes --target-format and string selection to FLOSS",
  async ({ cli }) => {
    const { root, command } = await workspace();
    const argsPath = join(root, "args.json");
    const output = await cli.run({
      arguments: [
        "inspect-floss-strings",
        "./sample.exe",
        "--string-types",
        "stack",
        "--min-length",
        "6",
        "--target-format",
        "sc64",
        "--format",
        "json",
      ],
      cwd: root,
      environment: {
        REA_FLOSS_COMMAND: command,
        FLOSS_STUB_MODE: "strings",
        FLOSS_STUB_ARGS: argsPath,
      },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeFlossEvidenceSchema.parse(output.json);
    expect(evidence.normalized_result.format).toBe("sc64");
    const { args } = JSON.parse(await readFile(argsPath, "utf8")) as {
      args: string[];
    };
    expect(args.slice(0, -1)).toEqual([
      "-j",
      "--large-file",
      "-n",
      "6",
      "-f",
      "sc64",
      "--only",
      "stack",
      "--",
    ]);
  },
);

posixCliTest(
  "exits with invalid input when FLOSS refuses the file",
  async ({ cli }) => {
    const { root, command } = await workspace();
    const output = await cli.run({
      arguments: ["inspect-floss-strings", "./sample.exe", "--format", "json"],
      cwd: root,
      environment: {
        REA_FLOSS_COMMAND: command,
        FLOSS_STUB_MODE: "unsupported",
      },
    });
    expect(output.exitCode).toBe(1);
    const error = analysisErrorProjectionSchema.parse(output.json);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("supports the following formats");
  },
);
