import { withVerifierCleanup } from "../../../scripts/lib/verifier-cleanup.mjs";
import { unknownTarget } from "../../../src/domain/targetIdentity.js";
import { afterEach, expect, it, vi } from "vitest";

import { toolContract } from "../../../src/contracts/toolContracts.js";
import { AnalysisCancelledError } from "../../../src/domain/analysisErrorCore.js";
import type {
  AdbAcquiredFilePartialObservation,
  AdbRequest,
} from "../../../src/domain/adb/adbDeviceAnalysis.js";
import {
  createAnalysisExecution,
  type RequestAnalysisPort,
} from "../../../src/ports/AnalysisProvider.js";
import {
  createEvidence,
  type Evidence,
  parseEvidence,
} from "../../../src/domain/evidence.js";
import { err, ok as resultOk } from "../../../src/domain/result.js";
import { createServer } from "../../../src/server/createServer.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestBinarySession } from "../../fixtures/binarySession.js";
import { phaseGate } from "../../support/lifecycleHarness.js";
import { observeToolCall } from "../../support/mcpToolCallObserver.js";
import {
  availableFixtureProvider,
  observed,
} from "../../fixtures/analysisExecution.js";
import { connectFixtureClient } from "../../support/mcp/mcpFixture.js";

const resources: Array<{ close(): Promise<unknown> }> = [];
const operations = [
  "list_browser_targets",
  "capture_browser_scenario",
  "inspect_electron_page",
  "list_javascript_runtime_targets",
] as const;
type ObservationOperation = (typeof operations)[number];

afterEach(async () => {
  await Promise.all(resources.splice(0).map((resource) => resource.close()));
});

it.each(operations)(
  "records and references partial Evidence from %s",
  async (selectedOperation) => {
    const session = createTestBinarySession(() => ({
      execute: () => Promise.resolve(observed(null)),
      close: () => Promise.resolve(resultOk(null)),
    }));
    const makeEvidence = (operation: ObservationOperation): Evidence =>
      createEvidence(
        unknownTarget("not-observed"),
        {
          id: "observation-fixture",
          name: "Observation fixture",
          version: "1",
        },
        {
          operation,
          parameters: {},
          result: { completed: true },
        },
        { immutable: true },
      );
    const evidence: Record<ObservationOperation, Evidence> = {
      list_browser_targets: makeEvidence("list_browser_targets"),
      capture_browser_scenario: makeEvidence("capture_browser_scenario"),
      inspect_electron_page: makeEvidence("inspect_electron_page"),
      list_javascript_runtime_targets: makeEvidence(
        "list_javascript_runtime_targets",
      ),
    };
    const cancellation: Record<ObservationOperation, AnalysisCancelledError> = {
      list_browser_targets: new AnalysisCancelledError("list_browser_targets", {
        partialObservation: evidence.list_browser_targets,
      }),
      capture_browser_scenario: new AnalysisCancelledError(
        "capture_browser_scenario",
        { partialObservation: evidence.capture_browser_scenario },
      ),
      inspect_electron_page: new AnalysisCancelledError(
        "inspect_electron_page",
        { partialObservation: evidence.inspect_electron_page },
      ),
      list_javascript_runtime_targets: new AnalysisCancelledError(
        "list_javascript_runtime_targets",
        { partialObservation: evidence.list_javascript_runtime_targets },
      ),
    };
    const identity = () => ({
      id: "observation-fixture",
      name: "Observation fixture",
      version: "1",
    });
    const unused = (): never => {
      throw new Error("unselected observation operation");
    };
    const server = createServer(
      { kind: "session", session },
      {
        browserObservation: {
          identity,
          listTargets: async () => err(cancellation.list_browser_targets),
          inspectPage: unused,
          analyzeBundle: unused,
          observeSession: unused,
          discoverWebMcpTools: unused,
          captureScreenshot: unused,
        },
        browserScenarioCapture: {
          identity,
          captureScenario: async () =>
            err(cancellation.capture_browser_scenario),
        },
        electronObservation: {
          identity,
          inspectPage: async () => err(cancellation.inspect_electron_page),
          listTargets: unused,
        },
        javascriptRuntimeObservation: {
          identity,
          listTargets: async () =>
            err(cancellation.list_javascript_runtime_targets),
          observe: unused,
        },
      },
    );
    const client = await connectFixtureClient(
      server,
      {
        name: "partial-observation-delivery",
        version: "1",
      },
      resources,
    );
    resources.push(session);

    const scenarioExample = toolContract("capture_browser_scenario")
      .examples[0];
    if (scenarioExample === undefined)
      throw new Error("browser scenario contract omitted its example");
    const inputs: Record<ObservationOperation, Record<string, unknown>> = {
      list_browser_targets: {
        cdp_endpoint: "http://127.0.0.1:9222",
      },
      capture_browser_scenario: scenarioExample.input,
      inspect_electron_page: {
        cdp_endpoint: "http://127.0.0.1:9222",
        target_id: "page",
        observation_ms: 0,
      },
      list_javascript_runtime_targets: {
        inspector_endpoint: "http://127.0.0.1:9222",
      },
    };
    const result = await client.callTool({
      name: selectedOperation,
      arguments: inputs[selectedOperation],
    });
    expect(result.isError).toBe(true);
    expect(parseMcpToolError(result)).toMatchObject({
      error: {
        code: "cancelled",
        details: {
          partial_observation: {
            kind: "retained-evidence",
            evidence_id: evidence[selectedOperation].evidence_id,
          },
        },
      },
    });
    expect(
      session.evidenceForAnalysis(evidence[selectedOperation].evidence_id),
    ).toBe(evidence[selectedOperation]);
  },
);

it("keeps a raw observation inline and exposes only the completed retry in the Evidence bundle", async () => {
  const operation = "pull_adb_file";
  const input = {
    serial: "fixture-01",
    device_path: "/documents/report.txt",
    output_directory: "/output",
  };
  const file = {
    client: {
      binary_path: "/bin/adb",
      path_source: "path",
      version: "1.0.41",
      installed_path: "/bin/adb",
    },
    serial: input.serial,
    device_path: input.device_path,
    local_path: "/output/report.txt",
  } as const;
  const partial = {
    provider_id: "adb",
    operation,
    result: { ...file, digest_status: "unknown" },
  } satisfies AdbAcquiredFilePartialObservation;
  const stopped = err(
    new AnalysisCancelledError(operation, { partialObservation: partial }),
  );
  const gate = phaseGate<AbortSignal | undefined>();
  const execute = vi
    .fn<RequestAnalysisPort<AdbRequest>["execute"]>()
    .mockImplementationOnce(async (_request, options) => {
      await gate.hold(options?.signal);
      return stopped;
    })
    .mockResolvedValueOnce(stopped)
    .mockResolvedValueOnce(
      resultOk(
        createAnalysisExecution(
          { ...file, bytes: 4, sha256: "a".repeat(64) },
          { id: "adb", name: "Fixture", version: null },
        ),
      ),
    );
  const session = createTestBinarySession(() => {
    throw new Error("unexpected deep analysis");
  });
  const server = createServer(
    { kind: "session", session },
    {
      adbDeviceAnalysis: {
        inspectAvailability: async () => availableFixtureProvider(),
        execute,
        async close() {},
      },
    },
  );
  server.enableRequestTracking();
  const client = await connectFixtureClient(
    server,
    { name: "raw-observation", version: "1" },
    resources,
  );
  resources.push(session);
  const request = { name: operation, arguments: input };
  const checkBundle = async (count: number) => {
    const reply = await client.callTool({
      name: "get_evidence_bundle",
      arguments: { detail: "summary", filters: { operation } },
    });
    expect(reply.isError).not.toBe(true);
    expect(reply.structuredContent).toMatchObject({
      result: { total_retained_records: count, matching_records: count },
    });
  };
  const controller = new AbortController();
  const observer = observeToolCall(operation, { kind: "none" });
  const pending = client.callTool(request, { signal: controller.signal });
  await withVerifierCleanup(async () => {
    const signal = await gate.reached(pending, "provider started");
    expect(signal?.aborted).toBe(false);
    controller.abort(new Error("cancel file fixture"));
    await expect(pending).rejects.toMatchObject({
      code: "REQUEST_TIMEOUT",
      message: expect.stringContaining("cancel file fixture"),
    });
    await observer.cancelled(server.drainRequests(), "provider cancellation");
    expect(signal?.aborted).toBe(true);
  }, [
    () => gate.release(),
    () => Promise.allSettled([pending]),
    () => observer.settled(server.drainRequests(), "provider settled"),
    async () => {
      expect(await server.drainRequests()).toBe(true);
    },
    () => observer.restore(),
  ]);
  expect(observer.replies).toEqual([]);
  await expect(client.ping()).resolves.toEqual({});
  await checkBundle(0);
  const inline = await client.callTool(request);
  expect(inline.isError).toBe(true);
  expect(parseMcpToolError(inline).error).toMatchObject({
    code: "cancelled",
    details: { partial_observation: partial },
  });
  await checkBundle(0);
  const completed = await client.callTool(request);
  expect(completed.isError).not.toBe(true);
  const evidence = parseEvidence(completed.structuredContent);
  expect(session.evidenceForAnalysis(evidence.evidence_id)).toEqual(evidence);
  await checkBundle(1);
});
