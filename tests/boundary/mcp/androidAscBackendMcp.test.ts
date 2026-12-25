import { join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { AscProvider } from "../../../src/android/AscProvider.js";
import { AndroidBackendRouter } from "../../../src/application/android/AndroidBackendRouter.js";
import type {
  AndroidAnalysisPort,
  AndroidAnalysisExecution,
} from "../../../src/ports/android/AndroidAnalysisPort.js";
import type {
  ExecutionOptions,
  ProviderAvailability,
} from "../../../src/ports/AnalysisProvider.js";
import type { AndroidRequest } from "../../../src/domain/android/androidAnalysis.js";
import type { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { AnalysisCapabilityUnavailableError } from "../../../src/domain/analysisErrorCore.js";
import type { BinaryTarget } from "../../../src/domain/binaryTargetTypes.js";
import { err, type Result } from "../../../src/domain/result.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { writeOrderedZip } from "../../fixtures/artifactEntryOrder.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

it("forwards inspect_android_package backend through MCP and refuses ASC without JADX fallback", async () => {
  const root = await createTestTempDirectory("rea-asc-mcp-package-");
  const apk = join(root, "fixture.apk");
  await writeOrderedZip(apk, ["AndroidManifest.xml", "classes.dex"]);

  const jadxCalls: AndroidRequest[] = [];
  const jadx: AndroidAnalysisPort = {
    inspectAvailability: async (): Promise<ProviderAvailability> => ({
      status: "available",
      code: null,
      reason: null,
      diagnostics: {},
    }),
    close: async () => {},
    execute: async (
      _target: BinaryTarget,
      request: AndroidRequest,
    ): Promise<Result<AndroidAnalysisExecution, AnalysisError>> => {
      jadxCalls.push(request);
      return err(
        new AnalysisCapabilityUnavailableError(
          "jadx",
          request.operation,
          "fixture JADX selected",
        ),
      );
    },
  };
  const ascProvider = new AscProvider({});
  const ascRequests: AndroidRequest[] = [];
  const asc: AndroidAnalysisPort = {
    inspectAvailability: (signal?: AbortSignal) =>
      ascProvider.inspectAvailability(signal),
    close: () => ascProvider.close(),
    execute: (
      target: BinaryTarget,
      request: AndroidRequest,
      options?: ExecutionOptions,
    ) => {
      ascRequests.push(request);
      return ascProvider.execute(target, request, options);
    },
  };
  const router = new AndroidBackendRouter({ jadx, asc });
  onTestFinished(() => router.close());

  const harness = await createApplicationMcpHarness({
    serverOptions: { androidAnalysis: router },
    clientIdentity: { name: "android-asc-package-regression", version: "1" },
  });
  onTestFinished(harness.close);
  const { client } = harness;

  const tool = (await client.listTools()).tools.find(
    (candidate) => candidate.name === "inspect_android_package",
  );
  expect(JSON.stringify(tool?.inputSchema)).toContain('"backend"');

  const rejected = await client.callTool({
    name: "inspect_android_package",
    arguments: { path: apk, backend: "asc" },
  });
  expect(rejected.isError).toBe(true);
  expect(parseMcpToolError(rejected).error).toMatchObject({
    code: "capability_unavailable",
    details: {
      provider_id: "asc",
      operation: "inspect_android_package",
      reason: expect.stringContaining(
        "DroidASC currently supports only search_android_classes",
      ),
    },
  });
  expect(jadxCalls).toEqual([]);
  expect(ascRequests).toHaveLength(1);
  expect(ascRequests[0]).toMatchObject({
    operation: "inspect_android_package",
    input: { path: apk, backend: "asc" },
  });
  expect(ascRequests[0]?.input).not.toHaveProperty("detail");

  const withDetail = await client.callTool({
    name: "inspect_android_package",
    arguments: { path: apk, backend: "asc", detail: "complete" },
  });
  expect(withDetail.isError).toBe(true);
  expect(ascRequests).toHaveLength(2);
  expect(ascRequests[1]).toMatchObject({
    operation: "inspect_android_package",
    input: { path: apk, backend: "asc" },
  });
  expect(ascRequests[1]?.input).not.toHaveProperty("detail");
  expect(jadxCalls).toEqual([]);

  await client.callTool({
    name: "inspect_android_package",
    arguments: { path: apk, backend: "jadx" },
  });
  expect(jadxCalls).toHaveLength(1);
  expect(jadxCalls[0]).toMatchObject({
    operation: "inspect_android_package",
    input: { path: apk, backend: "jadx" },
  });

  await client.callTool({
    name: "inspect_android_package",
    arguments: { path: apk },
  });
  expect(jadxCalls).toHaveLength(2);
  expect(jadxCalls[1]).toMatchObject({
    operation: "inspect_android_package",
    input: { path: apk },
  });
  expect(jadxCalls[1]?.input).not.toHaveProperty("backend");
  expect(ascRequests).toHaveLength(2);
});
