import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { buildMfcImage } from "../fixtures/mfcImage.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

cliTest("lists MFC classes identically over CLI and MCP", async ({ cli }) => {
  const root = await createTestTempDirectory("rea-mfc-cli-");
  const path = join(root, "app.exe");
  const { bytes } = buildMfcImage([
    { name: "CObject", size: 8 },
    { name: "CMainDoc", base: "CObject", vftables: [{}] },
    {
      name: "CShape",
      base: "CObject",
      schema: 2,
      create: true,
      vftables: [{ type: ".?AVCShape@@", serialize: 1 }],
    },
  ]);
  await writeFile(path, bytes);
  const result = await cli.run({
    arguments: [
      "inspect-mfc-classes",
      path,
      "--kind",
      "serializable",
      "--json",
    ],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = toolContract("inspect_mfc_classes").outputSchema.parse(
    result.json,
  );
  expect(evidence.normalized_result).toMatchObject({
    coverage: { status: "complete", total_classes: 3 },
    classes: [{ name: "CShape", vftable_link: "exact" }],
  });

  const call = await cli.sharedMcpCall!();
  const response = await call("inspect_mfc_classes", {
    path,
    kind: "serializable",
  });
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  expect(
    toolContract("inspect_mfc_classes").outputSchema.parse(
      response.structuredContent,
    ).normalized_result,
  ).toEqual(evidence.normalized_result);
  expect((await readFile(path)).equals(bytes)).toBe(true);

  const truncated = join(root, "truncated.exe");
  await writeFile(truncated, bytes.subarray(0, 0x2000));
  const refused = await cli.run({
    arguments: ["inspect-mfc-classes", truncated, "--json"],
  });
  expect(refused.exitCode).toBe(1);
  const mcpRefused = await call("inspect_mfc_classes", { path: truncated });
  expect(mcpRefused.isError).toBe(true);
  expectAdapterErrorParity(
    parseMcpToolError(mcpRefused).error,
    refused.json,
    "inspect_mfc_classes",
  );
});
