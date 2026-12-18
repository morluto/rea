import { createHash } from "node:crypto";
import { sha256 as digest } from "../support/sha256.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, expect } from "vitest";
import { toolContract } from "../../src/contracts/toolContracts.js";
import {
  v8CodeCacheFixture,
  withSyntheticLegacyHeader,
  withSyntheticNarrowHeader,
} from "../../src/v8/V8CodeCache.fixture.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

import { v8CodeCacheSchema } from "../../src/domain/v8/v8CodeCache.js";
import { isRecord } from "../../src/kernel/isRecord.js";
import { expectCliMcpEvidenceParity } from "../fixtures/cliMcpEvidenceParity.js";
import {
  expectAdapterErrorParity,
  parseMcpToolError,
} from "../fixtures/mcpToolError.js";
import { createCliCommandSession } from "../support/cli/cliCommandSession.js";
import {
  cliProcessEnvironment,
  definedCliEnvironment,
} from "../support/cli/cliFixture.js";
import {
  expectInspectionHints,
  fileInspectionTest,
} from "../support/mcp/fileInspection.js";
import { callStructured } from "../support/mcp/mcpFixture.js";

const operation = "inspect_v8_code_cache";
const outputSchema = toolContract(operation).outputSchema.safeExtend({
  normalized_result: v8CodeCacheSchema,
});
const cli = createCliCommandSession();
afterAll(() => cli.close());
const environment = definedCliEnvironment(cliProcessEnvironment(undefined));
const inspect = (cwd: string, path: string, ...options: string[]) =>
  cli.run({
    arguments: ["inspect-v8-code-cache", path, ...options, "--json"],
    cwd,
    environment,
  });

const expectLimitParity = (
  json: unknown,
  error: ReturnType<typeof parseMcpToolError>["error"],
  flag: string,
) => {
  const limit = error.details?.limit;
  if (!isRecord(limit)) throw new Error("Missing V8 cache limit");
  expect(limit).not.toHaveProperty("cli_flag");
  expect(error.details).not.toHaveProperty("related_cli_flags");
  expect(json).toEqual({
    ...error,
    details: {
      ...error.details,
      limit: { ...limit, cli_flag: flag },
      ...(flag === "--max-strings"
        ? { related_cli_flags: { min_string_bytes: "--min-string-bytes" } }
        : {}),
    },
    remediation: { action: expect.stringContaining(flag) },
  });
};
fileInspectionTest(
  "reports wide, synthetic narrow and synthetic six-word header extents through CLI and MCP",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-v8-cli-");
    await expectInspectionHints(client, operation);
    const marker = "EMBEDDED_CONFIG_KEY_7c1d";
    const wide = v8CodeCacheFixture(
      `var settings = { key: "${marker}" }; settings.key;`,
    );
    const payloadDigest = digest(wide.subarray(32));
    for (const [bytes, headerBytes] of [
      [wide, 32],
      [withSyntheticNarrowHeader(wide), 28],
      [withSyntheticLegacyHeader(wide), 24],
    ] as const) {
      const name = `header-${String(headerBytes)}.jsc`;
      const path = join(root, name);
      await writeFile(path, bytes);
      const input = headerBytes === 32 ? name : path;
      const result = await inspect(root, input, "--min-string-bytes", "8");
      expect(result.exitCode, result.stderr).toBe(0);
      const reply = await callStructured(client, operation, {
        path,
        min_string_bytes: 8,
      });
      expectCliMcpEvidenceParity(result.json, reply, input);
      const report = outputSchema.parse(reply).normalized_result;
      expect(report.limitations.join(" ")).toContain(
        "byte-pattern observations",
      );
      expect(report.artifact).toEqual({
        path,
        bytes: bytes.length,
        sha256: digest(bytes),
      });
      expect(report.header.magic).toBe(bytes.readUInt32LE(0));
      expect(report.header.magic_build_stable).toBe(0xc0de);
      expect(report.header.header_bytes).toBe(headerBytes);
      expect(report.header.fields).toHaveLength(headerBytes / 4);
      expect(report.payload).toMatchObject({
        offset: headerBytes,
        bytes: bytes.length - headerBytes,
        sha256: payloadDigest,
      });
      expect(report.coverage.status).toBe("complete");
      const observation = report.embedded_strings.find((entry) =>
        entry.text.includes(marker),
      );
      if (observation === undefined)
        throw new Error("Missing printable marker");
      expect(
        bytes
          .subarray(
            observation.offset,
            observation.offset + observation.retained_bytes,
          )
          .toString("latin1"),
      ).toBe(observation.text);
    }
  },
);

fileInspectionTest(
  "fails closed on a file that is not a V8 code cache",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-v8-cli-foreign-");
    const path = join(root, "random.bin");
    const foreign = Buffer.from(v8CodeCacheFixture());
    foreign.writeUInt32LE(0xdeadbeef, 0);
    await writeFile(path, foreign);
    const result = await inspect(root, path);
    expect(result.exitCode).toBe(1);
    const response = await client.callTool({
      name: operation,
      arguments: { path },
    });
    expectAdapterErrorParity(
      parseMcpToolError(response).error,
      result.json,
      operation,
    );
    expect(result.json).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_v8_code_cache",
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: foreign.length,
          sha256: createHash("sha256").update(foreign).digest("hex"),
        },
      },
    });
  },
);

fileInspectionTest(
  "retains file identity when a synthetic cache exceeds the string budget",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-v8-budget-");
    const path = join(root, "synthetic.jsc");
    const payload = Buffer.from("aaaa\0bbbb");
    const bytes = Buffer.concat([
      v8CodeCacheFixture().subarray(0, 32),
      payload,
    ]);
    bytes.writeUInt32LE(payload.length, 20);
    await writeFile(path, bytes);
    const result = await inspect(
      root,
      path,
      "--max-strings",
      "1",
      "--min-string-bytes",
      "4",
    );
    expect(result.exitCode, result.stderr).toBe(1);
    const response = await client.callTool({
      name: operation,
      arguments: { path, max_strings: 1, min_string_bytes: 4 },
    });
    const { error } = parseMcpToolError(response);
    expectLimitParity(result.json, error, "--max-strings");
    expect(error.details?.limit).not.toHaveProperty("required_value");
    expect(result.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation,
        reported_limits: { boundary: "max_strings", maximum: 1 },
        limit: {
          control_kind: "parameter",
          parameter: "max_strings",
          cli_flag: "--max-strings",
          effective_value: 1,
          unit: "count",
          minimum: 1,
          maximum: 65_536,
          default_value: 4096,
          applies_at: "next_call",
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_v8_code_cache",
          control: "max_strings",
          effective_value: 1,
          unit: "count",
          range: { minimum: 1, maximum: 65_536 },
          default_value: 4096,
        },
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
    });
  },
);

fileInspectionTest(
  "reports CLI-spelled recovery and details.limit for --max-file-bytes refusals",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-v8-cli-file-size-");
    const path = join(root, "module.jsc");
    const bytes = v8CodeCacheFixture("function f(){ return 1; } f();");
    await writeFile(path, bytes);
    const refused = await inspect(root, path, "--max-file-bytes", "36");
    expect(refused.exitCode, refused.stderr).toBe(1);
    const response = await client.callTool({
      name: operation,
      arguments: { path, max_file_bytes: 36 },
    });
    const { error } = parseMcpToolError(response);
    expectLimitParity(refused.json, error, "--max-file-bytes");
    expect(error.remediation.action).toContain("max_file_bytes");
    expect(error.remediation.action).toContain(
      `at least ${String(bytes.length)} bytes`,
    );
    expect(refused.json).toMatchObject({
      code: "resource_constraint",
      retryable: false,
      details: {
        operation,
        limit: {
          control_kind: "parameter",
          parameter: "max_file_bytes",
          cli_flag: "--max-file-bytes",
          effective_value: 36,
          unit: "bytes",
          minimum: 36,
          maximum: 67_108_864,
          default_value: 33_554_432,
          applies_at: "next_call",
          required_value: bytes.length,
        },
        refusal: {
          kind: "adjustable_budget",
          operation: "inspect_v8_code_cache",
          control: "max_file_bytes",
          effective_value: 36,
          unit: "bytes",
          range: { minimum: 36, maximum: 67_108_864 },
          default_value: 33_554_432,
          required_value: bytes.length,
        },
      },
    });
    const remediation = (refused.json as { remediation?: { action?: string } })
      .remediation?.action;
    expect(remediation).toContain("--max-file-bytes");
    expect(remediation).toContain("rea inspect-v8-code-cache");

    const admitted = await inspect(
      root,
      path,
      "--max-file-bytes",
      String(bytes.length),
    );
    expect(admitted.exitCode, admitted.stderr).toBe(0);
    const reply = await callStructured(client, operation, {
      path,
      max_file_bytes: bytes.length,
    });
    expectCliMcpEvidenceParity(admitted.json, reply, path);
    expect(
      outputSchema.parse(admitted.json).normalized_result.artifact.bytes,
    ).toBe(bytes.length);
  },
);

fileInspectionTest(
  "reports a short V8 code cache header as truncated through CLI and MCP",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-v8-short-");
    const path = join(root, "short.jsc");
    const bytes = v8CodeCacheFixture().subarray(0, 8);
    await writeFile(path, bytes);
    const result = await inspect(root, path);
    expect(result.exitCode).toBe(1);
    const response = await client.callTool({
      name: operation,
      arguments: { path },
    });
    const { error } = parseMcpToolError(response);
    expectAdapterErrorParity(error, result.json, operation);
    expect(error).toMatchObject({
      code: "unsupported_target",
      details: {
        operation,
        failure_kind: "truncated",
        format: "v8-code-cache",
        offset: 0,
        field: "header",
        available_bytes: 8,
        required_bytes: 24,
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        },
      },
    });
  },
);

fileInspectionTest(
  "reports a payload-length disagreement as a malformed target",
  async ({ client }) => {
    const root = await createTestTempDirectory("rea-v8-malformed-");
    const path = join(root, "truncated.jsc");
    const corrupt = Buffer.from(v8CodeCacheFixture());
    corrupt.writeUInt32LE(corrupt.readUInt32LE(20) + 8, 20);
    await writeFile(path, corrupt);
    const response = await client.callTool({
      name: "inspect_v8_code_cache",
      arguments: { path },
    });
    const result = await inspect(root, path);
    expect(result.exitCode).toBe(1);
    const { error } = parseMcpToolError(response);
    expectAdapterErrorParity(error, result.json, operation);
    expect(error).toMatchObject({
      code: "unsupported_target",
      details: {
        operation: "inspect_v8_code_cache",
        failure_kind: expect.stringMatching(/^(?:malformed|truncated)$/u),
        partial_observation: {
          kind: "file-snapshot-hash",
          path,
          bytes: corrupt.length,
          sha256: createHash("sha256").update(corrupt).digest("hex"),
        },
      },
    });
  },
);
