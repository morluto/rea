import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { MAP_SOLIDITY_SOURCE_CONTRACT } from "../../../src/contracts/evm/solidityMetadataToolContracts.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const SOURCE = "contract A {}\n";

cliTest("maps the same PCs through CLI and stdio MCP", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-solidity-source-map-cli-");
  const path = join(root, "output.json");
  const sourcePath = join(root, "A.sol");
  await writeFile(sourcePath, SOURCE);
  const compilerOutput = {
    sources: { "A.sol": { id: 0 } },
    contracts: {
      "A.sol": {
        A: {
          metadata: JSON.stringify({
            sources: { "A.sol": { content: SOURCE } },
          }),
          evm: {
            bytecode: { object: "60fe00", sourceMap: "9:1:0:-:0;" },
            deployedBytecode: { object: "60ff00", sourceMap: "0:13:0:-:0;" },
          },
        },
      },
    },
  };
  const artifact = JSON.stringify(compilerOutput);
  await writeFile(path, artifact);
  const expected_sha256 = createHash("sha256").update(artifact).digest("hex");
  const sources = [{ name: "A.sol", path: sourcePath }];
  const arguments_ = [
    "map-solidity-source",
    "output.json",
    "A.sol",
    "A",
    "deployed",
    "--pcs",
    "0",
    "--pcs",
    "1",
    "--json",
  ];
  const result = await cli.run({
    arguments: [...arguments_, "--sources", JSON.stringify(sources)],
    cwd: root,
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const rejected = await cli.run({
    arguments: [
      ...arguments_,
      "--sources",
      JSON.stringify([{ name: "A.sol", path: "A.sol" }]),
    ],
    cwd: root,
  });
  expect(rejected.exitCode).toBe(1);
  expect(rejected.json).toMatchObject({
    code: "VALIDATION_ERROR",
    fieldErrors: [
      {
        code: "invalid_format",
        path: "sources.0.path",
        message: "must be an absolute local filesystem path",
      },
    ],
  });
  const call = await cli.sharedMcpCall?.();
  if (call === undefined) throw new Error("Expected a stdio MCP session");
  const input = {
    path,
    source_unit: "A.sol",
    contract: "A",
    code: "deployed",
    pcs: [0, 1],
    sources,
  };
  const response = await call("map_solidity_source", input);
  expect(response.isError, JSON.stringify(response)).not.toBe(true);
  for (const value of [result.json, response.structuredContent]) {
    const evidence = MAP_SOLIDITY_SOURCE_CONTRACT.outputSchema.parse(value);
    expect(evidence.parameters).not.toHaveProperty("max_snippet_bytes");
    expect(evidence.normalized_result).toMatchObject({
      artifact_binding: "unverified",
      association: "aligned",
      sources: [{ binding: "verified" }],
      mappings: [
        {
          pc: 0,
          status: "mapped",
          source: {
            span_status: "association_unverified",
            snippet: { text: "contract A {}" },
          },
        },
        {
          pc: 1,
          status: "not_instruction_start",
          instruction: { start_pc: 0 },
        },
      ],
    });
  }

  const pinnedArguments = [
    ...arguments_,
    "--sources",
    JSON.stringify(sources),
    "--expected-sha256",
    expected_sha256,
  ];
  const pinned = await cli.run({ arguments: pinnedArguments, cwd: root });
  expect(pinned.exitCode, pinned.stderr).toBe(0);
  const pinnedResponse = await call("map_solidity_source", {
    ...input,
    expected_sha256,
  });
  expect(pinnedResponse.isError, JSON.stringify(pinnedResponse)).not.toBe(true);
  for (const value of [pinned.json, pinnedResponse.structuredContent]) {
    const evidence = MAP_SOLIDITY_SOURCE_CONTRACT.outputSchema.parse(value);
    expect(evidence.parameters).toMatchObject({ expected_sha256 });
    expect(evidence.normalized_result).toMatchObject({
      artifact: { sha256: expected_sha256 },
      artifact_binding: "matched",
      mappings: [
        {
          source: {
            span_status: "verified",
            snippet: { text: "contract A {}" },
          },
        },
        { status: "not_instruction_start" },
      ],
    });
  }

  const { bytecode, deployedBytecode } =
    compilerOutput.contracts["A.sol"].A.evm;
  deployedBytecode.sourceMap = bytecode.sourceMap;
  const swapped = JSON.stringify(compilerOutput);
  await writeFile(path, swapped);
  const facts = {
    reason: "invalid_value",
    expected: expected_sha256,
    observed: createHash("sha256").update(swapped).digest("hex"),
  };
  const changed = await cli.run({ arguments: pinnedArguments, cwd: root });
  expect(changed.exitCode).toBe(1);
  expect(changed.json).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["expectedSha256"], ...facts }] },
  });
  const mismatch = parseMcpToolError(
    await call("map_solidity_source", {
      ...input,
      expected_sha256,
    }),
  );
  expect(mismatch.error).toMatchObject({
    code: "invalid_request",
    details: { issues: [{ path: ["expected_sha256"], ...facts }] },
  });
});
