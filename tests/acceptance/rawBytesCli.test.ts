// distinct-adapter: CLI checks path/flag forwarding and exit status; MCP checks advertised annotations and structured errors.
import { writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

const fixture = async (offsets = [0x78]): Promise<string> => {
  const root = await createTestTempDirectory("rea-raw-bytes-cli-");
  const path = join(root, "data.bin");
  const bytes = Buffer.alloc(256, 0xaa);
  const signature = Buffer.from([0x50, 0x45, 0x00, 0x00]);
  for (const offset of offsets) signature.copy(bytes, offset);
  await writeFile(path, bytes);
  return path;
};

cliTest("reads a raw file slice through the public CLI", async ({ cli }) => {
  const path = await fixture();
  const result = await cli.run({
    arguments: [
      "inspect-raw-bytes",
      path,
      "--offset",
      "120",
      "--length",
      "8",
      "--json",
    ],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = toolContract("inspect_raw_bytes").outputSchema.parse(
    result.json,
  );
  expect(evidence.normalized_result.data_hex).toBe("50450000aaaaaaaa");
});

cliTest("searches a raw file through the public CLI", async ({ cli }) => {
  const path = await fixture();
  const result = await cli.run({
    arguments: ["search-raw-bytes", path, "50 45 00 00", "--json"],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const evidence = toolContract("search_raw_bytes").outputSchema.parse(
    result.json,
  );
  expect(
    evidence.normalized_result.matches.map(({ offset }) => offset),
  ).toEqual([120]);
});

cliTest(
  "resolves relative paths for both raw byte commands",
  async ({ cli }) => {
    const path = await fixture();
    for (const [command, options, contract] of [
      ["inspect-raw-bytes", ["--length", "4"], "inspect_raw_bytes"],
      ["search-raw-bytes", ["50 45"], "search_raw_bytes"],
    ] as const) {
      const result = await cli.run({
        arguments: [command, basename(path), ...options, "--json"],
        cwd: dirname(path),
      });
      expect(result.exitCode, result.stderr).toBe(0);
      const evidence = toolContract(contract).outputSchema.parse(result.json);
      expect(evidence.normalized_result.artifact.path).toBe(path);
    }
  },
);

cliTest("refuses a read longer than the ceiling", async ({ cli }) => {
  const path = await fixture();
  const result = await cli.run({
    arguments: ["inspect-raw-bytes", path, "--length", "4097", "--json"],
  });
  expect(result.exitCode).not.toBe(0);
});

cliTest(
  "forwards mask, start, page size and context from the CLI",
  async ({ cli }) => {
    const path = await fixture([16, 120, 192]);
    const result = await cli.run({
      arguments: [
        "search-raw-bytes",
        path,
        "5f 45 00 00",
        "--mask",
        "f0 ff ff ff",
        "--start-offset",
        "17",
        "--max-matches",
        "1",
        "--context-lines",
        "1",
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const { normalized_result: page } = toolContract(
      "search_raw_bytes",
    ).outputSchema.parse(result.json);
    expect(page).toMatchObject({
      start_offset: 17,
      complete: false,
      next_offset: 192,
    });
    expect(
      page.matches.map(({ offset, context }) => {
        if (context === null) throw new Error("Expected match context");
        return {
          offset,
          lines: context.split("\n").map((line) => line.split(":", 1)[0]),
        };
      }),
    ).toEqual([{ offset: 120, lines: ["00000060", "00000070", "00000080"] }]);
  },
);
