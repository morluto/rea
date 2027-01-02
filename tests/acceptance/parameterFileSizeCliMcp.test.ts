import { truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { devicetreeFixture } from "../../src/domain/firmware/devicetree.fixture.js";
import { MAX_DEVICETREE_FILE_BYTES } from "../../src/domain/firmware/devicetree.js";
import { MAX_INSPECT_WINDOWS_SHORTCUT_FILE_BYTES } from "../../src/domain/native/windowsShortcut.js";
import { PYTHON_PYC_READ_BUDGETS } from "../../src/domain/python/pythonPyc.js";
import { pythonPycFixture } from "../../src/python/PythonPyc.fixture.js";
import { windowsShortcutBytes } from "../fixtures/binaryDiagnostics/windowsShortcut.js";
import { parseMcpToolError } from "../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { cliTest } from "../support/cli/cliFixture.js";

import { erlangBeamFixture } from "../../src/erlang/Beam.fixture.js";
import { MAX_INSPECT_ERLANG_BEAM_FILE_BYTES } from "../../src/domain/erlang/beam.js";
import { v8CodeCacheFixture } from "../../src/v8/V8CodeCache.fixture.js";
import { MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES } from "../../src/domain/v8/v8CodeCache.js";

cliTest.for([
  {
    operation: "inspect_erlang_beam",
    limits: { max_chunks: 42, max_atoms: 201, max_table_rows: 117 },
    filename: "sample.beam",
    create: () => erlangBeamFixture(),
    maximum: MAX_INSPECT_ERLANG_BEAM_FILE_BYTES,
  },
  {
    operation: "inspect_v8_code_cache",
    limits: { max_strings: 707 },
    filename: "sample.jsc",
    create: () => v8CodeCacheFixture(),
    maximum: MAX_INSPECT_V8_CODE_CACHE_FILE_BYTES,
  },
  {
    operation: "inspect_windows_shortcut",
    limits: {},
    filename: "sample.lnk",
    create: () => windowsShortcutBytes(),
    maximum: MAX_INSPECT_WINDOWS_SHORTCUT_FILE_BYTES,
  },
  {
    operation: "inspect_python_pyc",
    limits: {},
    filename: "sample.pyc",
    create: () => pythonPycFixture(),
    maximum: PYTHON_PYC_READ_BUDGETS.max_file_bytes.maximum,
  },
  {
    operation: "inspect_devicetree",
    limits: {},
    filename: "board.dtb",
    create: () => devicetreeFixture(),
    maximum: MAX_DEVICETREE_FILE_BYTES,
  },
] as const)(
  "$operation distinguishes exact file retries from inputs beyond the parameter range",
  async ({ operation, filename, create, maximum, limits }, { cli }) => {
    const path = join(
      await createTestTempDirectory("rea-file-size-"),
      filename,
    );
    const bytes = create();
    await writeFile(path, bytes);
    const call = await cli.sharedMcpCall!();
    const inspect = async (limit: number) => {
      const result = await cli.run({
        arguments: [
          operation.replaceAll("_", "-"),
          path,
          "--max-file-bytes",
          String(limit),
          ...Object.entries(limits).flatMap(([name, value]) => [
            `--${name.replaceAll("_", "-")}`,
            String(value),
          ]),
          "--json",
        ],
      });
      const reply = await call(operation, {
        path,
        max_file_bytes: limit,
        ...limits,
      });
      return { result, reply };
    };
    const refused = async (limit: number, size: number) => {
      const { result, reply } = await inspect(limit);
      expect(result.exitCode).toBe(1);
      const errors = [result.json, parseMcpToolError(reply).error];
      for (const error of errors)
        expect(error).toMatchObject({
          code: "resource_constraint",
          details: {
            operation,
            resource: "file-size",
            reported_limits: {
              ...limits,
              max_file_bytes: limit,
              observed_file_bytes: size,
            },
          },
        });
      return errors;
    };

    const selected = bytes.length - 1;
    for (const error of await refused(selected, bytes.length))
      expect(error).toMatchObject({
        details: {
          limit: { parameter: "max_file_bytes", required_value: bytes.length },
          refusal: { kind: "adjustable_budget", required_value: bytes.length },
        },
      });

    const { result, reply } = await inspect(bytes.length);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(reply.isError).not.toBe(true);

    await truncate(path, maximum + 1);
    for (const error of await refused(selected, maximum + 1)) {
      expect(error).not.toHaveProperty("details.limit");
      expect(error).toMatchObject({
        details: {
          refusal: { kind: "fixed_ceiling", limit: maximum, unit: "bytes" },
        },
      });
    }
  },
);
