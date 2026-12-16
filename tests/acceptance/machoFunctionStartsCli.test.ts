import type { Client } from "@modelcontextprotocol/client";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect } from "vitest";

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
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";

const operation = "inspect_macho_function_starts";
const command = "inspect-macho-function-starts";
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
const hex = (value: bigint): string => `0x${value.toString(16)}`;

interface InspectOptions {
  readonly architecture?: "arm64" | "x86_64";
  readonly kind?: "all" | "starts" | "data";
  readonly offset?: number;
  readonly limit?: number;
}

const inspect = async (
  client: Client,
  path: string,
  options: InspectOptions = {},
) => {
  const flags = Object.entries(options).flatMap(([key, value]) => [
    `--${key.replaceAll("_", "-")}`,
    String(value),
  ]);
  const result = await runCli(path, flags);
  expect(result.exitCode, result.stderr).toBe(0);
  const reply = (await client.callTool({
    name: operation,
    arguments: { path, ...options },
  })) as { isError?: boolean; structuredContent?: unknown };
  expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
  expectCliMcpEvidenceParity(result.json, reply.structuredContent, path);
  return schema.parse(reply.structuredContent);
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

fileInspectionTest(
  "reads Mach-O function starts identically over CLI and MCP",
  async ({ client }) => {
    await expectInspectionHints(client, operation);
    const bytes = arm64FunctionStartsImage();
    const path = await createTestTempFile(
      "rea-macho-function-starts-",
      "program",
      bytes,
    );
    const evidence = await inspect(client, path);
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

    const startsOnly = await inspect(client, path, { kind: "starts" });
    expect(startsOnly.normalized_result.data_in_code_entries).toEqual([]);
    expect(startsOnly.normalized_result.coverage).toEqual(
      evidence.normalized_result.coverage,
    );

    const page = await inspect(client, path, {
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
  },
);

fileInspectionTest(
  "selects a universal Mach-O slice and counts it across CLI and MCP",
  async ({ client }) => {
    const universal = await createTestTempFile(
      "rea-macho-function-starts-universal-",
      "universal",
      machoFunctionStartsUniversal(
        arm64FunctionStartsImage(),
        x64FunctionStartsImage(),
      ),
    );
    const counted = await inspect(client, universal, {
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

    const selected = await inspect(client, universal, {
      architecture: "x86_64",
    });
    expect(selected.subject.identity).toMatchObject({
      format: "mach-o-universal",
      architecture: "x86_64",
    });
    expect(
      selected.normalized_result.starts.map((start) => start.vmaddr),
    ).toEqual(functionStartAddresses(X64_DELTAS).map(hex));
  },
);

fileInspectionTest(
  "keeps Evidence ranges inside the selected universal slice across CLI and MCP",
  async ({ client }) => {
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
      const evidence = await inspect(client, path, {
        architecture: "arm64",
        limit: 0,
      });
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

fileInspectionTest(
  "refuses a truncated Mach-O identically over CLI and MCP",
  async ({ client }) => {
    const truncated = await createTestTempFile(
      "rea-macho-function-starts-truncated-",
      "truncated",
      arm64FunctionStartsImage().subarray(0, 20),
    );
    const refused = await runCli(truncated);
    expect(refused.exitCode).toBe(1);
    expect(refused.json).toMatchObject({
      details: { operation, path: truncated },
    });
    const mcpRefused = await client.callTool({
      name: operation,
      arguments: { path: truncated },
    });
    expect(mcpRefused.isError).toBe(true);
    expectAdapterErrorParity(
      parseMcpToolError(mcpRefused).error,
      refused.json,
      operation,
    );
  },
);
