import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect } from "vitest";
import { fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  FileDescriptorProtoSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { protobufDescriptorsSchema } from "../../src/domain/managed/protobufDescriptors.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import {
  assembly,
  assemblyWithDescriptors,
  descriptor,
  namedDescriptor,
  splitBase64,
} from "../fixtures/protobufAssembly.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createSharedCliRunner } from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "recover_protobuf_descriptors";
const runCli = createSharedCliRunner(afterAll);
const command = "recover-protobuf-descriptors";
const completeEvidenceSchema = toolContract(operation).outputSchema.safeExtend({
  normalized_result: protobufDescriptorsSchema,
});

const write = async () => {
  const path = join(
    await createTestTempDirectory("rea-protobuf-cli-"),
    "Demo.dll",
  );
  await writeFile(path, assembly(splitBase64(descriptor())));
  return path;
};

fileInspectionTest(
  "advertises recover_protobuf_descriptors and returns the same Evidence through CLI and MCP",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const path = await write();
    const result = await runCli([command, path, "--json"]);
    expect(result.exitCode, result.stderr).toBe(0);
    const reply = await callStructured(client, operation, { path });
    expectCliMcpEvidenceParity(result.json, reply, path);
    const report = completeEvidenceSchema.parse(reply).normalized_result;
    expect(report.descriptors).toMatchObject([
      {
        file: "greeter.proto",
        package: "demo",
        services: [{ name: "Greeter", methods: [{ name: "SayHello" }] }],
      },
    ]);
    expect(report.descriptor_set).not.toBeNull();
    expect(report.coverage.status).toBe("complete");
  },
);

fileInspectionTest(
  "reports the exhausted descriptor budget through CLI and MCP",
  async ({ client }) => {
    const path = await write();
    const flag = "--max-descriptor-bytes";
    const result = await runCli([command, path, flag, "8", "--json"]);
    expect(result.exitCode).toBe(1);
    const { error } = parseMcpToolError(
      await client.callTool({
        name: operation,
        arguments: { path, max_descriptor_bytes: 8 },
      }),
    );
    expect(error.code).toBe("resource_constraint");
    const limit = error.details?.limit;
    if (!isRecord(limit)) throw new Error("Missing descriptor limit");
    expect(limit).toMatchObject({
      parameter: "max_descriptor_bytes",
      effective_value: 8,
      unit: "bytes",
    });
    expect(limit).not.toHaveProperty("cli_flag");
    // The CLI exposes the option in both the limit and recovery guidance.
    expect(result.json).toEqual({
      ...error,
      details: { ...error.details, limit: { ...limit, cli_flag: flag } },
      remediation: { action: expect.stringContaining(flag) },
    });
  },
);

for (const conflict of [false, true])
  fileInspectionTest(
    `retains descriptor bytes through CLI and MCP with same-name conflict ${String(conflict)}`,
    async ({ client }) => {
      const first = namedDescriptor("shared.proto", "First");
      const second = conflict
        ? namedDescriptor("shared.proto", "Other")
        : Buffer.from(first);
      const independent = namedDescriptor("independent.proto", "Independent");
      const path = join(
        await createTestTempDirectory("rea-protobuf-duplicates-"),
        "Duplicates.dll",
      );
      await writeFile(
        path,
        assemblyWithDescriptors([first, second, independent]),
      );
      const cli = await runCli([command, path, "--json"]);
      expect(cli.exitCode, cli.stderr).toBe(0);
      const reply = await callStructured(client, operation, { path });
      expectCliMcpEvidenceParity(cli.json, reply, path);
      const report = completeEvidenceSchema.parse(reply).normalized_result;
      expect(report.coverage).toEqual({
        status: conflict ? "partial" : "complete",
        static_constructors: 1,
        decode_sites: 3,
      });
      expect(report.descriptors.map(({ file }) => file)).toEqual([
        "shared.proto",
        "independent.proto",
      ]);
      expect(report.descriptors[0]?.message_types).toEqual(["First"]);
      const set = fromBinary(
        FileDescriptorSetSchema,
        Buffer.from(report.descriptor_set!.base64, "base64"),
      );
      for (const [index, bytes] of [first, independent].entries())
        expect(
          Buffer.from(
            toBinary(FileDescriptorProtoSchema, set.file[index]!),
          ).equals(bytes),
        ).toBe(true);
      expect(report.rejected).toEqual([]);
      expect(report.limitations).toEqual([
        "1 descriptor(s) repeat an earlier file name; only the first is listed.",
        ...(conflict
          ? [
              "1 descriptor(s) repeat an earlier file name with different bytes; only the first is listed.",
            ]
          : []),
      ]);
    },
  );
