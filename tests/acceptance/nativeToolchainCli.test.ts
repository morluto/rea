import { dirname } from "node:path";
import { afterAll, expect, it } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { elfImage } from "../../src/native/dwarf/DwarfUnits.fixture.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempFile } from "../fixtures/temporaryDirectory.js";
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "identify_native_toolchain";
const command = "identify-native-toolchain";
const schema = toolContract(operation).outputSchema;
const cli = createCliCommandSession();
afterAll(() => cli.close());
const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
const runCli = (path: string, flags: string[] = [], cwd = process.cwd()) =>
  cli.run({
    arguments: [command, path, "--json", ...flags],
    cwd,
    environment,
  });

const strings = (...values: readonly string[]): Buffer =>
  Buffer.from(`\0${values.join("\0")}\0`, "latin1");

const ocamlImage = () =>
  elfImage({
    type: 2,
    sections: [
      {
        name: ".rodata",
        body: strings("OCAMLRUNPARAM", "The OCaml runtime, version 5.2.0"),
      },
    ],
  });

fileInspectionTest(
  "identifies a toolchain through CLI and MCP with the same Evidence",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = await createTestTempFile(
      "rea-native-toolchain-",
      "program",
      ocamlImage(),
    );
    const result = await runCli(path);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, { path });
    expectCliMcpEvidenceParity(result.json, reply, path);
    const evidence = schema.parse(reply);
    expect(evidence.normalized_result.verdict).toMatchObject({
      status: "identified",
      language: "ocaml",
      confidence: "high",
      version: "5.2.0",
    });
    expect(evidence.normalized_result.coverage.status).toBe("complete");
    expect(evidence.parameters).toEqual({ path });
    expect(evidence.subject?.identity).toMatchObject({ format: "elf" });
    // The ELF header and three section headers precede the .rodata payload.
    const rodata = 64 + 3 * 64;
    expect(evidence.locations).toEqual([
      { kind: "artifact-path", path },
      { kind: "file-offset-range", start: rodata + 1, end: rodata + 14 },
      { kind: "file-offset-range", start: rodata + 15, end: rodata + 47 },
    ]);
  },
);

fileInspectionTest(
  "reports unknown for an image without markers through CLI and MCP",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-native-toolchain-none-",
      "plain",
      elfImage(),
    );
    const result = await runCli(path);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, { path });
    expectCliMcpEvidenceParity(result.json, reply, path);
    const evidence = schema.parse(reply);
    expect(evidence.normalized_result.verdict).toMatchObject({
      status: "unknown",
      unknown_reason: "no_markers",
    });
    expect(evidence.parameters).toEqual({ path });
  },
);

fileInspectionTest(
  "reports partial coverage when max_scan_bytes stops before a marker across CLI and MCP",
  async ({ client }) => {
    // SHF_ALLOC | SHF_EXECINSTR: an instruction section is searched last.
    const image = elfImage({
      sections: [
        { name: ".text", flags: 6n, body: strings("GHCRTS", "hs_init") },
        { name: ".data", body: Buffer.alloc(8192) },
      ],
    });
    const path = await createTestTempFile(
      "rea-native-toolchain-partial-",
      "program",
      image,
    );
    const flags = ["--max-scan-bytes", "4096"];
    const result = await runCli(path, flags);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, {
      path,
      max_scan_bytes: 4096,
    });
    expectCliMcpEvidenceParity(result.json, reply, path);
    const evidence = schema.parse(reply);
    expect(evidence.parameters).toEqual({ path, max_scan_bytes: 4096 });
    expect(evidence.normalized_result.verdict.unknown_reason).toBe(
      "no_markers",
    );
    expect(evidence.normalized_result.coverage).toMatchObject({
      status: "partial",
      examined_bytes: 4096,
      image_bytes: image.length,
      stopped_by: "max_scan_bytes",
    });
    expect(evidence.normalized_result.coverage.reason).toContain(
      "max_scan_bytes",
    );
    expect(evidence.normalized_result.limitations).toContain(
      evidence.normalized_result.coverage.reason,
    );

    const fullResult = await runCli(path);
    expect(fullResult.exitCode, fullResult.stderr).toBe(0);
    const fullReply = await callStructured(client, operation, { path });
    expectCliMcpEvidenceParity(fullResult.json, fullReply, path);
    const full = schema.parse(fullReply);
    expect(full.normalized_result.verdict.language).toBe("haskell");
    expect(full.normalized_result.markers[0]?.locations[0]?.section).toBe(
      ".text",
    );
  },
);

fileInspectionTest(
  "reports the same structured max_file_bytes refusal through CLI and MCP and accepts a raised budget",
  async ({ client }) => {
    const path = await createTestTempFile(
      "rea-native-toolchain-budget-",
      "program",
      ocamlImage(),
    );
    const rejected = await runCli(path, ["--max-file-bytes", "64"]);
    expect(rejected.exitCode).toBe(1);
    const response = await client.callTool({
      name: operation,
      arguments: { path, max_file_bytes: 64 },
    });
    const error = parseMcpToolError(response).error;
    expect(error).toMatchObject({
      code: "resource_constraint",
      details: {
        operation,
        resource: "file-size",
        limit: {
          parameter: "max_file_bytes",
          effective_value: 64,
          minimum: 64,
          maximum: 536_870_912,
          default_value: 536_870_912,
          unit: "bytes",
        },
      },
    });
    expect(error.details?.limit).not.toHaveProperty("cli_flag");
    expect(rejected.json).toMatchObject({
      code: "resource_constraint",
      details: {
        operation,
        resource: "file-size",
        limit: {
          parameter: "max_file_bytes",
          effective_value: 64,
          minimum: 64,
          maximum: 536_870_912,
          default_value: 536_870_912,
          unit: "bytes",
          cli_flag: "--max-file-bytes",
        },
      },
      remediation: {
        action: expect.stringContaining("--max-file-bytes"),
      },
    });

    const accepted = await runCli(path, ["--max-file-bytes", "65536"]);
    expect(accepted.exitCode, accepted.stderr).toBe(0);
    const reply = await callStructured(client, operation, {
      path,
      max_file_bytes: 65_536,
    });
    expectCliMcpEvidenceParity(accepted.json, reply, path);
    const evidence = schema.parse(reply);
    expect(evidence.parameters).toEqual({ path, max_file_bytes: 65_536 });
    expect(evidence.normalized_result.verdict.language).toBe("ocaml");
  },
);

it("accepts explicit default budget values and records them in parameters", async () => {
  const path = await createTestTempFile(
    "rea-native-toolchain-explicit-",
    "program",
    ocamlImage(),
  );
  const omitted = await runCli(path);
  expect(omitted.exitCode, omitted.stderr).toBe(0);
  const defaults = {
    max_file_bytes: 536_870_912,
    max_scan_bytes: 67_108_864,
    max_version_bytes: 65_536,
    max_structure_bytes: 16_777_216,
  };
  const explicit = await runCli(
    path,
    Object.entries(defaults).flatMap(([key, value]) => [
      `--${key.replaceAll("_", "-")}`,
      String(value),
    ]),
  );
  expect(explicit.exitCode, explicit.stderr).toBe(0);
  const omittedEvidence = schema.parse(omitted.json);
  const explicitEvidence = schema.parse(explicit.json);
  expect(explicitEvidence.normalized_result).toEqual(
    omittedEvidence.normalized_result,
  );
  expect(explicitEvidence.parameters).toEqual({ path, ...defaults });
  expect(explicitEvidence.evidence_id).not.toBe(omittedEvidence.evidence_id);
});

it("resolves a relative path against the working directory", async () => {
  const path = await createTestTempFile(
    "rea-native-toolchain-cli-rel-",
    "program",
    elfImage(),
  );
  const result = await runCli("program", [], dirname(path));
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = schema.parse(result.json);
  expect(evidence.subject?.local_path).toBe(path);
  expect(evidence.caller_input_path).toBe("program");
});
