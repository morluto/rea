import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  coffFile,
  sectionDefinitionAux,
} from "../../src/native/coff/CoffObject.fixture.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const { outputSchema } = toolContract("inspect_coff_object");

cliTest(
  "lists COFF object symbols identically over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-coff-cli-");
    const path = join(root, "a.obj");
    const bytes = coffFile({
      sections: [{ name: ".text", data: Buffer.from([0xc3]) }],
      symbols: [
        {
          name: ".text",
          section: 1,
          storageClass: 3,
          aux: [sectionDefinitionAux({ length: 1 })],
        },
        { name: "a_symbol_with_a_long_name", section: 1 },
      ],
    });
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-coff-object",
        "a.obj",
        "--view",
        "symbols",
        "--offset",
        "1",
        "--json",
      ],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = outputSchema.parse(result.json);
    expect(evidence).toMatchObject({
      operation: "inspect_coff_object",
      caller_input_path: "a.obj",
    });
    expect(evidence.normalized_result).toMatchObject({
      format: "coff-object",
      coverage: { symbols: { total: 2, slots: 3 } },
      page: { view: "symbols", returned: 1, next_offset: null },
      symbols: [{ index: 2, name: { text: "a_symbol_with_a_long_name" } }],
    });

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_coff_object", {
      path: evidence.normalized_result.artifact.path,
      view: "symbols",
      offset: 1,
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      outputSchema.parse(response.structuredContent).normalized_result,
    ).toEqual(evidence.normalized_result);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const truncated = join(root, "truncated.obj");
    await writeFile(truncated, bytes.subarray(0, 30));
    const refused = await cli.run({
      arguments: ["inspect-coff-object", truncated, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: {
        operation: "inspect_coff_object",
        path: truncated,
        failure_kind: "truncated",
        format: "coff",
      },
    });
    const mcpRefused = await call("inspect_coff_object", { path: truncated });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      "inspect_coff_object",
    );
  },
);
