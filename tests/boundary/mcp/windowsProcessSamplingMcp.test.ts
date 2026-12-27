import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

import { pe } from "../../../src/domain/binaryTarget.fixture.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { windowsProcessSamplingResultSchema } from "../../../src/domain/native/windowsProcessSampling.js";
import { NativeWindowsProvider } from "../../../src/native/NativeWindowsProvider.js";
import { createServer } from "../../../src/server/createServer.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { linkFixtureClient } from "../../support/mcp/mcpFixture.js";

it("serves sample_windows_process over MCP with validated PE Evidence and clean close", async () => {
  const dir = await createTestTempDirectory("rea-win-proc-sample-mcp-");
  const exePath = join(dir, "sample-target.exe");
  await writeFile(exePath, pe(0x8664));

  const provider = new NativeWindowsProvider(
    {},
    "win32",
    undefined,
    undefined,
    async (req) => ({
      ok: true,
      result: {
        pid: req.pid,
        executable: req.executable,
        launch_time: 1700000500.0,
        mapped_nt_path: "\\Device\\HarddiskVolume3\\sample-target.exe",
        windows_directory: "C:\\Windows",
        memory: {
          private_usage_bytes: 12_000_000,
          working_set_bytes: 18_000_000,
          peak_working_set_bytes: 20_000_000,
          pagefile_usage_bytes: 12_000_000,
          page_fault_count: 500,
        },
        cpu: { kernel_time_ms: 10, user_time_ms: 25 },
        handle_count: 42,
        gdi_object_count: 5,
        user_object_count: 3,
        total_threads: 4,
        threads_truncated: false,
        threads: [
          {
            tid: 1001,
            creation_time: 1700000500.0,
            kernel_time_ms: 10,
            user_time_ms: 25,
            name: "Main",
          },
        ],
        modules_available: true,
        total_modules: 2,
        modules_truncated: false,
        modules: [
          {
            path: String(req.executable),
            base_address: "0x140000000",
            size_bytes: 65536,
          },
          {
            path: "C:\\Windows\\System32\\ntdll.dll",
            base_address: "0x7ff900000000",
            size_bytes: 2097152,
          },
        ],
        truncated: false,
        gaps: [],
      },
    }),
  );

  const session = createTestBinarySession(provider);
  const server = createServer({ kind: "session", session });
  const client = await linkFixtureClient(server, {
    name: "windows-process-sampling-mcp",
    version: "1",
  });
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      try {
        await server.close();
      } finally {
        await session.close();
      }
    }
  });

  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: exePath },
  });
  expect(opened.isError).not.toBe(true);

  const sampled = await client.callTool({
    name: "sample_windows_process",
    arguments: { pid: 5555, duration_ms: 0 },
  });
  expect(sampled.isError).not.toBe(true);
  const evidence = parseEvidence(sampled.structuredContent);
  const parsed = windowsProcessSamplingResultSchema.parse(
    evidence.normalized_result,
  );
  expect(parsed.process.pid).toBe(5555);
  expect(parsed.memory_summary.final_private_bytes).toBe(12_000_000);
  expect(parsed.modules.third_party_count).toBe(0);
  expect(parsed.coverage).toBe("complete");
  expect(evidence.parameters).not.toHaveProperty("producer_limits");
  expect(parsed.limitations.at(-1)).toContain("fixed 64 MiB output budget");

  const closed = await client.callTool({
    name: "close_binary",
    arguments: {},
  });
  expect(closed.isError).not.toBe(true);
});

it("applies producer_limits.output_bytes to sample_windows_process refusals, Evidence, and limits over MCP", async () => {
  const dir = await createTestTempDirectory("rea-win-proc-budget-mcp-");
  const exePath = join(dir, "budget-target.exe");
  await writeFile(exePath, pe(0x8664));

  const provider = new NativeWindowsProvider(
    {},
    "win32",
    undefined,
    undefined,
    async (req) => ({
      ok: true,
      result: {
        pid: req.pid,
        executable: req.executable,
        launch_time: 1700000500.0,
        mapped_nt_path: "\\Device\\HarddiskVolume3\\budget-target.exe",
        windows_directory: "C:\\Windows",
        memory: {
          private_usage_bytes: 12_000_000,
          working_set_bytes: 18_000_000,
          peak_working_set_bytes: 20_000_000,
          pagefile_usage_bytes: 12_000_000,
          page_fault_count: 500,
        },
        cpu: { kernel_time_ms: 10, user_time_ms: 25 },
        handle_count: 42,
        gdi_object_count: 5,
        user_object_count: 3,
        total_threads: 4,
        threads_truncated: false,
        threads: [
          {
            tid: 1001,
            creation_time: 1700000500.0,
            kernel_time_ms: 10,
            user_time_ms: 25,
            name: "Main",
          },
        ],
        modules_available: true,
        total_modules: 2,
        modules_truncated: false,
        modules: [
          {
            path: String(req.executable),
            base_address: "0x140000000",
            size_bytes: 65536,
          },
          {
            path: "C:\\Windows\\System32\\ntdll.dll",
            base_address: "0x7ff900000000",
            size_bytes: 2097152,
          },
        ],
        truncated: false,
        gaps: [],
      },
    }),
  );

  const session = createTestBinarySession(provider);
  const server = createServer({ kind: "session", session });
  const client = await linkFixtureClient(server, {
    name: "windows-process-budget-mcp",
    version: "1",
  });
  onTestFinished(async () => {
    try {
      await client.close();
    } finally {
      try {
        await server.close();
      } finally {
        await session.close();
      }
    }
  });

  const listed = await client.listTools();
  const tool = listed.tools.find(
    ({ name }) => name === "sample_windows_process",
  );
  expect(tool).toBeDefined();
  const properties = (tool?.inputSchema.properties ?? {}) as Record<
    string,
    { properties?: Record<string, { maximum?: number }> }
  >;
  expect(properties.producer_limits?.properties?.output_bytes?.maximum).toBe(
    268_435_456,
  );

  const opened = await client.callTool({
    name: "open_binary",
    arguments: { path: exePath },
  });
  expect(opened.isError).not.toBe(true);

  const refused = await client.callTool({
    name: "sample_windows_process",
    arguments: {
      pid: 5555,
      duration_ms: 100,
      interval_ms: 50,
      max_samples: 2,
      producer_limits: { output_bytes: 1_000 },
    },
  });
  expect(refused.isError).toBe(true);
  const { error } = parseMcpToolError(refused);
  expect(error.details?.refusal).toEqual({
    kind: "adjustable_budget",
    operation: "sample_windows_process",
    control: "producer_limits.output_bytes",
    effective_value: 1_000,
    unit: "bytes",
    range: { minimum: 1, maximum: 268_435_456 },
    default_value: 67_108_864,
  });
  const reported = error.details?.reported_limits as
    | { lower_bound?: number }
    | undefined;
  expect(reported?.lower_bound).toBeGreaterThan(1_000);
  expect(error.details?.limit).toMatchObject({
    control_kind: "parameter",
    parameter: "producer_limits.output_bytes",
    effective_value: 1_000,
    maximum: 268_435_456,
  });
  expect(error.details?.limit).not.toHaveProperty("required_value");
  expect(error.remediation.action).toContain("producer_limits.output_bytes");

  const admitted = await client.callTool({
    name: "sample_windows_process",
    arguments: {
      pid: 5555,
      duration_ms: 100,
      interval_ms: 50,
      max_samples: 2,
      producer_limits: { output_bytes: 80_000_000 },
    },
  });
  expect(admitted.isError, JSON.stringify(admitted.content)).not.toBe(true);
  const admittedEvidence = parseEvidence(admitted.structuredContent);
  expect(admittedEvidence.parameters.producer_limits).toEqual({
    output_bytes: 80_000_000,
  });
  const admittedResult = windowsProcessSamplingResultSchema.parse(
    admittedEvidence.normalized_result,
  );
  expect(admittedResult.sampling.sample_count).toBe(2);
  expect(admittedResult.limitations.at(-1)).toContain("80000000");
  expect(admittedResult.limitations.at(-1)).toContain(
    "producer_limits.output_bytes",
  );

  const outOfRange = await client.callTool({
    name: "sample_windows_process",
    arguments: {
      pid: 5555,
      duration_ms: 0,
      producer_limits: { output_bytes: 268_435_457 },
    },
  });
  expect(outOfRange.isError).toBe(true);

  const closed = await client.callTool({
    name: "close_binary",
    arguments: {},
  });
  expect(closed.isError).not.toBe(true);
});
