import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { expect } from "vitest";

import { contractNamed } from "../../src/cli/contractCliDescription.js";
import { CAPA_TOOL_CONTRACTS } from "../../src/contracts/capa/capaToolContracts.js";
import { analysisErrorProjectionSchema } from "../../src/domain/analysisErrorProjectionSchema.js";
import { capaMatchesSchema } from "../../src/domain/capa/capaMatches.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { CAPA_STUB_SAMPLE, writeCapaStub } from "../fixtures/capa/capaStub.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeCapaEvidenceSchema = contractNamed(
  CAPA_TOOL_CONTRACTS,
  "inspect_capa_matches",
).outputSchema.safeExtend({ normalized_result: capaMatchesSchema });
const posixCliTest = cliTest.skipIf(process.platform === "win32");

const workspace = async () => {
  const root = await createTestTempDirectory("rea-capa-cli-");
  const command = await writeCapaStub(root);
  await writeFile(join(root, "sample.exe"), CAPA_STUB_SAMPLE);
  return { root, command };
};

// distinct-adapter: CLI checks relative paths against the working directory, exit codes and --capa-format beside --format. MCP checks the advertised annotations, ATT&CK and MBC mappings and the rules_path refusal.
posixCliTest(
  "reports capabilities for a relative file through inspect-capa-matches",
  async ({ cli }) => {
    const { root, command } = await workspace();
    const output = await cli.run({
      arguments: ["inspect-capa-matches", "./sample.exe", "--format", "json"],
      cwd: root,
      environment: { REA_CAPA_COMMAND: command, CAPA_STUB_MODE: "match" },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeCapaEvidenceSchema.parse(output.json);
    expect(isAbsolute(evidence.normalized_result.artifact.path)).toBe(true);
    expect(evidence.normalized_result.artifact.path).toMatch(/sample\.exe$/u);
    expect(evidence.normalized_result.capa.version).toBe("7.4.0");
    expect(evidence.normalized_result.rules.map(({ name }) => name)).toEqual([
      "encrypt data using RC4 PRGA",
    ]);
  },
);

posixCliTest(
  "exits with invalid input when capa refuses the file",
  async ({ cli }) => {
    const { root, command } = await workspace();
    const output = await cli.run({
      arguments: ["inspect-capa-matches", "./sample.exe", "--format", "json"],
      cwd: root,
      environment: { REA_CAPA_COMMAND: command, CAPA_STUB_MODE: "unsupported" },
    });
    expect(output.exitCode).toBe(1);
    const error = analysisErrorProjectionSchema.parse(output.json);
    expect(error.code).toBe("invalid_request");
    expect(error.message).toContain("unsupported file type");
  },
);

posixCliTest(
  "passes --capa-format to capa alongside the --format output option",
  async ({ cli }) => {
    const { root, command } = await workspace();
    const args = join(root, "args.json");
    const output = await cli.run({
      arguments: [
        "inspect-capa-matches",
        "./sample.exe",
        "--capa-format",
        "sc64",
        "--format",
        "json",
      ],
      cwd: root,
      environment: {
        REA_CAPA_COMMAND: command,
        CAPA_STUB_MODE: "match",
        CAPA_STUB_ARGS: args,
      },
    });
    expect(output.exitCode, output.stderr).toBe(0);
    const evidence = completeCapaEvidenceSchema.parse(output.json);
    expect(evidence.normalized_result.format).toBe("sc64");
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
    };
    expect(recorded.args.slice(0, 4)).toEqual(["-j", "-q", "-f", "sc64"]);
  },
);
