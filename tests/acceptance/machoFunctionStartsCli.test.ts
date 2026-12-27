import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  arm64FunctionStartsImage,
  functionStartAddresses,
  ARM64_DELTAS,
  X64_DELTAS,
  machoFunctionStartsUniversal,
  x64FunctionStartsImage,
} from "../../src/native/apple/MachoFunctionStarts.fixture.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import {
  createTestTempDirectory,
  createTestTempFile,
} from "../fixtures/temporaryDirectory.js";
import {
  cliTest,
  type SharedMcpCall,
  type TestCli,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";

const operation = "inspect_macho_function_starts";
const command = "inspect-macho-function-starts";
const schema = toolContract(operation).outputSchema;
const hex = (value: bigint): string => `0x${value.toString(16)}`;

interface InspectOptions {
  readonly architecture?: "arm64" | "x86_64";
  readonly kind?: "all" | "starts" | "data";
  readonly offset?: number;
  readonly limit?: number;
}

const cliFlags = (options: InspectOptions): string[] =>
  Object.entries(options).flatMap(([key, value]) => [
    `--${key.replaceAll("_", "-")}`,
    String(value),
  ]);

const inspectOverAdapters = async (
  cli: TestCli,
  call: SharedMcpCall,
  path: string,
  options: InspectOptions = {},
) => {
  const result = await cli.run({
    arguments: [command, path, "--json", ...cliFlags(options)],
  });
  expect(result.exitCode, result.stderr).toBe(0);
  const response = await call(operation, { path, ...options });
  expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
  expectCliMcpEvidenceParity(result.json, response.structuredContent, path);
  return schema.parse(response.structuredContent);
};

/** Rewrite the arm64 slice's LC_FUNCTION_STARTS `dataoff` and `datasize`. */
const redirectStarts = (
  image: Buffer,
  dataoff: number,
  datasize: number,
): Buffer => {
  const copy = Buffer.from(image);
  const count = copy.readUInt32LE(16);
  let at = 32;
  for (let index = 0; index < count; index += 1) {
    const command = copy.readUInt32LE(at);
    if (command === 0x26) {
      copy.writeUInt32LE(dataoff, at + 8);
      copy.writeUInt32LE(datasize, at + 12);
      return copy;
    }
    at += copy.readUInt32LE(at + 4);
  }
  throw new Error("fixture has no LC_FUNCTION_STARTS");
};

cliTest(
  "exports the selected Mach-O table's continuation and final offset in CSV and TSV",
  async ({ cli }) => {
    const path = await createTestTempFile(
      "rea-macho-pages-",
      "program",
      arm64FunctionStartsImage(),
    );
    for (const [kind, table, format] of [
      ["starts", "starts", "csv"],
      ["data", "data_in_code_entries", "tsv"],
    ] as const) {
      for (const offset of [1, 2]) {
        const result = await cli.run({
          arguments: [
            command,
            path,
            ...cliFlags({ kind, offset, limit: 1 }),
            "--format",
            format,
            "--filter-output",
            `normalized_result.${table}`,
            "--columns",
            "index",
          ],
        });
        expect(result.exitCode, result.stderr).toBe(0);
        const [header, ...rows] = result.stdout.trimEnd().split(/\r?\n/u);
        expect(rows).toEqual(["index", String(offset)]);
        const meta = JSON.parse(header!.slice("# rea-delimited-v1 ".length));
        expect(meta.pagination).toEqual({
          kind,
          offset,
          limit: 1,
          returned: 1,
          total: 3,
          next_offset: offset === 1 ? 2 : null,
        });
      }
    }
  },
);

cliTest(
  "reads Mach-O function starts identically over CLI and packaged MCP",
  async ({ cli }) => {
    const bytes = arm64FunctionStartsImage();
    const path = await createTestTempFile(
      "rea-macho-function-starts-",
      "program",
      bytes,
    );
    const call = await cli.sharedMcpCall!();
    const evidence = await inspectOverAdapters(cli, call, path);
    expect(evidence.operation).toBe(operation);
    expect(evidence.normalized_result.format).toBe("macho");
    expect(evidence.normalized_result.architecture).toBe("arm64");
    expect(evidence.normalized_result.coverage).toMatchObject({
      status: "complete",
      total_starts: 3,
      total_data_in_code: 3,
    });
    expect(
      evidence.normalized_result.starts.map((start) => start.vmaddr),
    ).toEqual(functionStartAddresses(ARM64_DELTAS).map(hex));
    // The default kind returns both tables, including data-in-code owners.
    expect(evidence.normalized_result.data_in_code_entries[2]).toMatchObject({
      kind: 0x42,
      owner: { index: 2 },
    });
    expect((await readFile(path)).equals(bytes)).toBe(true);

    const startsOnly = await inspectOverAdapters(cli, call, path, {
      kind: "starts",
    });
    expect(startsOnly.normalized_result.data_in_code_entries).toEqual([]);
    expect(startsOnly.normalized_result.coverage).toEqual(
      evidence.normalized_result.coverage,
    );

    const page = await inspectOverAdapters(cli, call, path, {
      kind: "starts",
      offset: 1,
      limit: 1,
    });
    expect(page.normalized_result.starts.map((start) => start.vmaddr)).toEqual([
      hex(functionStartAddresses(ARM64_DELTAS)[1]!),
    ]);
    expect(page.normalized_result.page).toMatchObject({
      kind: "starts",
      offset: 1,
      limit: 1,
      returned_starts: 1,
      total_starts: 3,
      next_starts_offset: 2,
      returned_data: 0,
      next_data_offset: null,
    });

    const universal = await createTestTempFile(
      "rea-macho-function-starts-universal-",
      "universal",
      machoFunctionStartsUniversal(bytes, x64FunctionStartsImage()),
    );
    const counted = await inspectOverAdapters(cli, call, universal, {
      architecture: "arm64",
      limit: 0,
    });
    expect(counted.subject.identity).toMatchObject({
      format: "mach-o-universal",
      architecture: "arm64",
    });
    expect(counted.normalized_result.coverage).toMatchObject({
      status: "complete",
      total_starts: 3,
      total_data_in_code: 3,
    });
    expect(counted.normalized_result.starts).toEqual([]);
    expect(counted.normalized_result.selected_slice).toMatchObject({
      offset: 0x1000,
    });

    const selected = await inspectOverAdapters(cli, call, universal, {
      architecture: "x86_64",
    });
    expect(selected.subject.identity).toMatchObject({
      format: "mach-o-universal",
      architecture: "x86_64",
    });
    expect(
      selected.normalized_result.starts.map((start) => start.vmaddr),
    ).toEqual(functionStartAddresses(X64_DELTAS).map(hex));

    const truncated = await createTestTempFile(
      "rea-macho-function-starts-truncated-",
      "truncated",
      bytes.subarray(0, 20),
    );
    const refused = await cli.run({
      arguments: [command, truncated, "--json"],
    });
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: { operation, path: truncated },
    });
    const mcpRefused = await call(operation, { path: truncated });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      operation,
    );
  },
);

fileInspectionTest(
  "advertises inspect_macho_function_starts and keeps ranges inside the selected slice",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const root = await createTestTempDirectory(
      "rea-macho-function-starts-slice-range-",
    );
    const arm = arm64FunctionStartsImage();
    const ranges = async (image: Buffer, name: string) => {
      const path = join(root, name);
      await writeFile(
        path,
        machoFunctionStartsUniversal(image, x64FunctionStartsImage()),
      );
      const response = await client.callTool({
        name: operation,
        arguments: { path, architecture: "arm64", limit: 0 },
      });
      expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
      const evidence = schema.parse(response.structuredContent);
      return {
        report: evidence.normalized_result,
        ranges: evidence.locations.filter(
          (location) => location.kind === "file-offset-range",
        ),
      };
    };
    // The arm64 slice spans [0x1000, 0x6000); the x86_64 slice starts at 0x6000.
    const outside = await ranges(redirectStarts(arm, arm.length, 4), "past");
    expect(outside.report.function_starts).toMatchObject({
      dataoff: arm.length,
      datasize: 4,
      file_offset: 0x1000 + arm.length,
    });
    expect(outside.report.coverage.status).toBe("partial");
    expect(
      outside.ranges.every(
        (range) => "end" in range && range.end <= 0x1000 + arm.length,
      ),
    ).toBe(true);
    expect(
      outside.ranges.some(
        (range) => "start" in range && range.start === 0x1000 + arm.length,
      ),
    ).toBe(false);

    const straddling = await ranges(
      redirectStarts(arm, arm.length - 0x100, 0x400),
      "straddling",
    );
    expect(straddling.report.function_starts).toMatchObject({
      dataoff: arm.length - 0x100,
      datasize: 0x400,
    });
    expect(straddling.ranges).toContainEqual({
      kind: "file-offset-range",
      start: 0x1000 + arm.length - 0x100,
      end: 0x1000 + arm.length,
    });
  },
);
