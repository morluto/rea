import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { describe, expect } from "vitest";

import { createWebScreenshotArtifact } from "../../../src/domain/webScreenshot.js";
import { encodePng } from "../../../src/domain/pngEncoder.js";
import { cliTest, type TestCli } from "../../support/cli/cliFixture.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  grayscale16Png,
  pngChunk,
  pngFromIdat,
} from "../../fixtures/pngChunk.js";

const COMMAND_LINE_LIMIT_BYTES = 1024 * 1024;

const noisePng = (width: number, height: number): Buffer => {
  const rows = Array.from({ length: height }, () =>
    Buffer.concat([Buffer.of(0), randomBytes(width * 3)]),
  );
  return pngFromIdat(width, height, 2, deflateSync(Buffer.concat(rows)));
};

describe("browser comparison JSON file inputs", () => {
  cliTest(
    "compares indexed screenshots by color across reordered palettes",
    async ({ cli }) => {
      const frame = (row: number, palette: number[]) =>
        JSON.stringify(
          createWebScreenshotArtifact(
            pngFromIdat(
              2,
              1,
              3,
              deflateSync(Buffer.of(0, row)),
              undefined,
              1,
              Buffer.from(palette),
            ),
          ),
        );
      const result = await cli.run({
        arguments: [
          "compare-web-screenshots",
          frame(0x40, [10, 20, 30, 40, 50, 60]),
          frame(0x80, [40, 50, 60, 10, 20, 30]),
          "--json",
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.json).toMatchObject({
        normalized_result: {
          status: "identical",
          compared_pixels: 2,
          maximum_channel_delta: 0,
        },
      });
    },
  );

  cliTest(
    "compares a grayscale mask from the PNG encoder with its RGB equivalent",
    async ({ cli }) => {
      const gray = encodePng(2, 1, 0, Buffer.from([0, 45, 240]));
      const rgb = encodePng(
        2,
        1,
        2,
        Buffer.from([0, 45, 45, 45, 240, 240, 240]),
      );
      const result = await cli.run({
        arguments: [
          "compare-web-screenshots",
          JSON.stringify(createWebScreenshotArtifact(gray)),
          JSON.stringify(createWebScreenshotArtifact(rgb)),
          "--json",
        ],
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.json).toMatchObject({
        normalized_result: {
          status: "identical",
          compared_pixels: 2,
          maximum_channel_delta: 0,
        },
      });
    },
  );

  cliTest(
    "preserves empty and omitted regions and identifies invalid region JSON",
    async ({ cli }) => {
      const artifact = JSON.stringify(
        createWebScreenshotArtifact(noisePng(2, 2)),
      );
      const omitted = await cli.run({
        arguments: ["compare-web-screenshots", artifact, artifact, "--json"],
      });
      expect(omitted.exitCode, omitted.stderr).toBe(0);
      expect(omitted.json).not.toHaveProperty("parameters.regions");
      expect(omitted.json).not.toHaveProperty("normalized_result.region_diffs");
      const empty = await cli.run({
        arguments: [
          "compare-web-screenshots",
          artifact,
          artifact,
          "--regions",
          "[]",
          "--max-working-memory-bytes",
          "1048576",
          "--json",
        ],
      });
      expect(empty.exitCode, empty.stderr).toBe(0);
      expect(empty.json).toMatchObject({
        parameters: { regions: [] },
        normalized_result: { region_diffs: [] },
      });
      const malformed = await cli.run({
        arguments: [
          "compare-web-screenshots",
          artifact,
          artifact,
          "--regions",
          "{",
          "--json",
        ],
      });
      expect(malformed.exitCode, malformed.stderr).toBe(1);
      expect(malformed.json).toMatchObject({
        code: "invalid_request",
        details: {
          issues: [
            expect.objectContaining({
              path: ["regions"],
              reason: "invalid_format",
            }),
          ],
        },
      });
    },
  );

  cliTest(
    "compares screenshot artifacts too large for a command-line argument",
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-screenshot-files-");
      const artifact = JSON.stringify(
        createWebScreenshotArtifact(noisePng(640, 640)),
      );
      expect(Buffer.byteLength(artifact)).toBeGreaterThan(
        COMMAND_LINE_LIMIT_BYTES,
      );
      const before = join(root, "before.json");
      const after = join(root, "after.json");
      await writeFile(before, artifact);
      await writeFile(after, artifact);

      const comparison = await cli.run({
        arguments: ["compare-web-screenshots", before, after, "--json"],
        environment: process.env,
      });
      expect(comparison.exitCode, comparison.stderr).toBe(0);
      expect(comparison.signal).toBeNull();
      expect(comparison.json).toMatchObject({
        operation: "compare_web_screenshots",
        normalized_result: { status: "identical", changed_pixels: 0 },
      });
    },
  );

  cliTest(
    "reports which screenshot artifact failed validation",
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-screenshot-invalid-");
      const valid = createWebScreenshotArtifact(noisePng(2, 2));
      const before = join(root, "before.json");
      await writeFile(before, JSON.stringify({ ...valid, bytes: 1 }));

      const invalidArtifact = await cli.run({
        arguments: [
          "compare-web-screenshots",
          before,
          JSON.stringify(valid),
          "--json",
        ],
        environment: process.env,
      });
      expect(invalidArtifact.exitCode, invalidArtifact.stderr).toBe(1);
      expect(invalidArtifact.signal).toBeNull();
      expect(invalidArtifact.json).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "compare_web_screenshots",
          issues: [
            {
              path: ["beforeJson"],
              message: "Screenshot artifact digest or size mismatch",
            },
          ],
        },
      });
    },
  );

  cliTest(
    "refuses inline text that is not JSON under its CLI key and keeps a missing file's own failure",
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-screenshot-json-");
      const valid = JSON.stringify(createWebScreenshotArtifact(noisePng(2, 2)));
      const malformed = await cli.run({
        arguments: ["compare-web-screenshots", valid, "{", "--json"],
        environment: process.env,
      });
      expect(malformed.exitCode, malformed.stderr).toBe(1);
      expect(malformed.json).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "compare_web_screenshots",
          issues: [
            expect.objectContaining({
              path: ["afterJson"],
              reason: "invalid_format",
            }),
          ],
        },
      });
      const missing = join(root, "missing.json");
      const absent = await cli.run({
        arguments: ["compare-web-screenshots", missing, valid, "--json"],
        environment: process.env,
      });
      expect(absent.exitCode, absent.stderr).toBe(1);
      expect(absent.json).toMatchObject({ input_path: missing });
    },
  );

  cliTest(
    "reports malformed PNG chunks as invalid input and valid unsupported PNGs as unsupported targets",
    async ({ cli }) => {
      await assertPngInputErrorProjections(cli);
    },
  );

  cliTest(
    "identifies a missing capture file instead of reporting malformed JSON",
    async ({ cli }) => {
      const root = await createTestTempDirectory("rea-capture-missing-");
      const missing = join(root, "before.json");

      const missingCapture = await cli.run({
        arguments: ["compare-web-captures", missing, "{}", "--json"],
        environment: process.env,
      });
      expect(missingCapture.exitCode, missingCapture.stderr).toBe(1);
      expect(missingCapture.signal).toBeNull();
      expect(missingCapture.json).toMatchObject({
        code: "invalid_request",
        details: {
          operation: "compare_web_captures",
          issues: [
            {
              reason: "invalid_value",
              message: expect.stringContaining(`(ENOENT): ${missing}`),
            },
          ],
        },
        input_path: missing,
        input_reason: "read-failed",
      });
    },
  );
});

const assertPngInputErrorProjections = async (cli: TestCli): Promise<void> => {
  const damagedBytes = noisePng(1, 1);
  damagedBytes[29] = (damagedBytes[29] ?? 0) ^ 1;
  const damaged = JSON.stringify(createWebScreenshotArtifact(damagedBytes));
  const valid = JSON.stringify(createWebScreenshotArtifact(noisePng(1, 1)));
  const damagedPng = await cli.run({
    arguments: ["compare-web-screenshots", valid, damaged, "--json"],
    environment: process.env,
  });
  expect(damagedPng.exitCode, damagedPng.stderr).toBe(1);
  expect(damagedPng.signal).toBeNull();
  expect(damagedPng.json).toMatchObject({
    code: "invalid_request",
    details: {
      operation: "compare_web_screenshots",
      issues: [
        {
          path: ["afterJson", "data_base64"],
          reason: "invalid_format",
          message: expect.any(String),
        },
      ],
    },
  });

  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const malformedDeflate = JSON.stringify(
    createWebScreenshotArtifact(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", header),
        pngChunk("IDAT", Buffer.from("bad")),
        pngChunk("IEND", Buffer.alloc(0)),
      ]),
    ),
  );
  const malformedDeflatePng = await cli.run({
    arguments: ["compare-web-screenshots", malformedDeflate, valid, "--json"],
    environment: process.env,
  });
  expect(malformedDeflatePng.exitCode, malformedDeflatePng.stderr).toBe(1);
  expect(malformedDeflatePng.signal).toBeNull();
  expect(malformedDeflatePng.json).toMatchObject({
    code: "invalid_request",
    details: {
      operation: "compare_web_screenshots",
      issues: [
        {
          path: ["beforeJson", "data_base64"],
          reason: "invalid_format",
          message: "Invalid PNG image data",
        },
      ],
    },
  });

  const grayscale = JSON.stringify(
    createWebScreenshotArtifact(grayscale16Png()),
  );
  const unsupportedPng = await cli.run({
    arguments: ["compare-web-screenshots", grayscale, grayscale, "--json"],
    environment: process.env,
  });
  expect(unsupportedPng.exitCode, unsupportedPng.stderr).toBe(1);
  expect(unsupportedPng.signal).toBeNull();
  expect(unsupportedPng.json).toMatchObject({
    code: "unsupported_target",
    details: { operation: "compare_web_screenshots" },
  });

  const oversizedHeader = Buffer.alloc(13);
  oversizedHeader.writeUInt32BE(0x7fffffff, 0);
  oversizedHeader.writeUInt32BE(1, 4);
  oversizedHeader.set([8, 6, 0, 0, 0], 8);
  const hugeDimensions = JSON.stringify(
    createWebScreenshotArtifact(
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        pngChunk("IHDR", oversizedHeader),
        pngChunk("IDAT", deflateSync(Buffer.from([0]))),
        pngChunk("IEND", Buffer.alloc(0)),
      ]),
    ),
  );
  const oversizedPng = await cli.run({
    arguments: [
      "compare-web-screenshots",
      hugeDimensions,
      hugeDimensions,
      "--json",
    ],
    environment: process.env,
  });
  expect(oversizedPng.exitCode, oversizedPng.stderr).toBe(1);
  expect(oversizedPng.signal).toBeNull();
  expect(oversizedPng.json).toMatchObject({
    code: "resource_constraint",
    details: {
      operation: "compare_web_screenshots",
      resource: "memory",
      reported_limits: {
        maximum_working_memory_bytes: 256 * 1024 * 1024,
        estimated_working_memory_bytes: "25769803902",
        before_dimensions: { width: 0x7fffffff, height: 1 },
        after_dimensions: { width: 0x7fffffff, height: 1 },
      },
    },
  });
};
