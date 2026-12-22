import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  MFC_CODE_RVA,
  MFC_DATA_RVA,
  mfcRuntimeClassImage,
} from "../fixtures/binaryDiagnostics/mfcRuntimeClasses.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const OPERATION = "inspect_mfc_runtime_classes";

cliTest(
  "lists MFC runtime classes identically over CLI and MCP",
  async ({ cli }) => {
    const path = join(await createTestTempDirectory("rea-mfc-cli-"), "app.exe");
    const bytes = mfcRuntimeClassImage(32, [
      { at: MFC_DATA_RVA, name: "CObject", size: 4 },
      {
        at: MFC_DATA_RVA + 0x40,
        name: "CShape",
        size: 24,
        schema: 0x80000003,
        create: MFC_CODE_RVA + 0x800,
        base: MFC_DATA_RVA,
      },
    ]);
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-mfc-runtime-classes",
        path,
        "--kind",
        "serializable",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = toolContract(OPERATION).outputSchema.parse(result.json);
    expect(evidence).toMatchObject({
      operation: OPERATION,
      confidence: "derived",
      normalized_result: {
        coverage: { status: "complete", classes: 2, serializable_classes: 1 },
        classes: [
          {
            name: "CShape",
            schema: { number: 3, versionable: true },
            base: { link: "direct", name: "CObject", address: "0x10002000" },
          },
        ],
      },
    });

    const call = await cli.sharedMcpCall!();
    const response = await call(OPERATION, { path, kind: "serializable" });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      toolContract(OPERATION).outputSchema.parse(response.structuredContent)
        .normalized_result,
    ).toEqual(evidence.normalized_result);
    expect((await readFile(path)).equals(bytes)).toBe(true);
  },
);
