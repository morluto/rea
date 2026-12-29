import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import { kallsymsImage } from "../../src/native/kernel/KernelSymbols.fixture.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const { outputSchema } = toolContract("inspect_kernel_symbols");

cliTest(
  "lists kallsyms names identically over CLI and MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-kallsyms-cli-");
    const path = join(root, "vmlinux");
    const bytes = kallsymsImage();
    await writeFile(path, bytes);
    const result = await cli.run({
      arguments: [
        "inspect-kernel-symbols",
        "vmlinux",
        "--offset",
        "1",
        "--json",
      ],
      cwd: root,
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const evidence = outputSchema.parse(result.json);
    expect(evidence).toMatchObject({
      operation: "inspect_kernel_symbols",
      caller_input_path: "vmlinux",
    });
    expect(evidence.normalized_result).toMatchObject({
      status: "located",
      coverage: { symbols: { total: 3 } },
      page: { returned: 2, next_offset: null },
      symbols: [
        { index: 1, name: { text: "do_work_ops" } },
        { index: 2, name: { text: "fn_2" } },
      ],
    });

    const call = await cli.sharedMcpCall!();
    const response = await call("inspect_kernel_symbols", {
      path: evidence.normalized_result.artifact.path,
      offset: 1,
    });
    expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
    expect(
      outputSchema.parse(response.structuredContent).normalized_result,
    ).toEqual(evidence.normalized_result);
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const inconsistent = join(root, "bad");
    await writeFile(inconsistent, kallsymsImage({ numSyms: 900 }));
    const refused = await cli.run({
      arguments: ["inspect-kernel-symbols", inconsistent, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: {
        operation: "inspect_kernel_symbols",
        path: inconsistent,
        failure_kind: "malformed",
        format: "kallsyms",
      },
    });
    const mcpRefused = await call("inspect_kernel_symbols", {
      path: inconsistent,
    });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      "inspect_kernel_symbols",
    );
  },
);
