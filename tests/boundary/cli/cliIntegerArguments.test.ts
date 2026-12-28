import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect } from "vitest";

import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

cliTest(
  "refuses an empty value beside a valid one in a repeated integer option",
  async ({ cli }) => {
    const result = await cli.run({
      arguments: [
        "inspect-web-network-capture",
        "/nonexistent/capture.qlog",
        "qlog",
        "--record=0",
        "--record=",
        "--json",
      ],
    });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        expect.objectContaining({ path: expect.stringContaining("record") }),
      ],
    });
  },
);

cliTest(
  "keeps decimal byte-entropy windows and the omitted-length default",
  async ({ cli }) => {
    const path = join(
      await createTestTempDirectory("rea-entropy-options-"),
      "sample.bin",
    );
    await writeFile(
      path,
      Uint8Array.from({ length: 256 }, (_, index) => index),
    );
    const window = async (...flags: string[]): Promise<unknown> => {
      const result = await cli.run({
        arguments: ["inspect-byte-entropy", path, ...flags, "--json"],
      });
      expect(result.exitCode, result.stdout).toBe(0);
      const { normalized_result: report } = JSON.parse(result.stdout) as {
        normalized_result: { block_size: number; window: unknown };
      };
      return { block_size: report.block_size, window: report.window };
    };

    expect(await window()).toEqual({
      block_size: 4096,
      window: { offset: 0, length: 256 },
    });
    expect(
      await window("--offset=016", "--length=16", "--block-size=256"),
    ).toEqual({ block_size: 256, window: { offset: 16, length: 16 } });
    expect(await window("--offset=0", "--length=0")).toEqual({
      block_size: 4096,
      window: { offset: 0, length: 0 },
    });
  },
);

cliTest.for([
  {
    rule: "a power-of-two block size",
    field: "blockSize",
    arguments: [
      "inspect-byte-entropy",
      "/nonexistent/sample.bin",
      "--block-size=384",
    ],
  },
  {
    rule: "a one-based source line",
    field: "line",
    arguments: [
      "trace-web-source-location",
      "/nonexistent/manifest.json",
      "0",
      "/nonexistent/app.js.map",
      "https://example.test/app.js.map",
      "0",
      "0",
    ],
  },
])(
  "requires $rule before reading files",
  async ({ field, arguments: command }, { cli }) => {
    const result = await cli.run({ arguments: [...command, "--json"] });
    expect(result.exitCode).toBe(1);
    expect(result.json).toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        expect.objectContaining({ path: expect.stringContaining(field) }),
      ],
    });
  },
);
