import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { protobufDescriptorsSchema } from "../../src/domain/managed/protobufDescriptors.js";
import {
  assembly,
  descriptor,
  splitBase64,
} from "../fixtures/protobufAssembly.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const completeEvidenceSchema = toolContract(
  "recover_protobuf_descriptors",
).outputSchema.safeExtend({ normalized_result: protobufDescriptorsSchema });

const write = async () => {
  const path = join(
    await createTestTempDirectory("rea-protobuf-cli-"),
    "Demo.dll",
  );
  await writeFile(path, assembly(splitBase64(descriptor())));
  return path;
};

cliTest(
  "recover-protobuf-descriptors returns the files and a set",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: ["recover-protobuf-descriptors", await write(), "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const report = completeEvidenceSchema.parse(result.json).normalized_result;
    expect(report.descriptors.map(({ file }) => file)).toEqual([
      "greeter.proto",
    ]);
    expect(report.coverage.status).toBe("complete");
  },
);

cliTest(
  "recover-protobuf-descriptors names the descriptor budget it exhausted",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "recover-protobuf-descriptors",
        await write(),
        "--max-descriptor-bytes",
        "8",
        "--json",
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      details: {
        limit: { parameter: "max_descriptor_bytes", effective_value: 8 },
      },
    });
  },
);
