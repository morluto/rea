import * as fs from "node:fs/promises";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { runProviderAnalysis } from "../../src/application/DirectAnalysis.js";
import { executeArtifactPathInspection } from "../../src/application/artifacts/ArtifactPathInspection.js";
import * as artifactSession from "../../src/composition/artifactSession.js";
import { parseConfig } from "../../src/config/parseConfig.js";
import { artifactInspectionResultSchema } from "../../src/domain/artifactInspection.js";
import { createServer } from "../../src/server/createServer.js";
import type { RequestTrackingMcpServer } from "../../src/server/RequestTrackingMcpServer.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";
import { createSingleEntryZip } from "../fixtures/zipNames.js";
import { phaseGate, settledCause } from "../support/lifecycleHarness.js";
import { ownArtifactSession } from "../support/mcp/artifactSession.js";
import { mcpTest as it } from "../support/mcp/mcpFixture.js";
import { evidenceResult } from "../support/mcp/toolResult.js";
import { observeToolCall } from "../support/mcpToolCallObserver.js";

vi.mock("node:fs/promises", { spy: true });

it("skips path classification for an already cancelled artifact request", async () => {
  const path = await createTestTempDirectory("rea-artifact-kind-admission-");
  const stat = vi.mocked(fs.stat);
  stat.mockClear();
  const result = await executeArtifactPathInspection(
    artifactSession.createArtifactPathInspection({}),
    path,
    {},
    { signal: AbortSignal.abort() },
  );
  expect(stat).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCancelledError", operation: "inspect_artifact" },
  });
});

const holdClassification = async (path: string) => {
  const controller = new AbortController();
  const gate = phaseGate();
  const { stat } = await vi.importActual<typeof fs>("node:fs/promises");
  let classified = false;
  const classification = vi
    .mocked(fs.stat)
    .mockImplementation(async (candidate, options) => {
      const metadata = await stat(candidate, options);
      if (candidate === path && !classified) {
        classified = true;
        await gate.hold();
      }
      return metadata;
    });
  return {
    controller,
    gate,
    finish: async (
      pending: Promise<unknown>,
      server?: RequestTrackingMcpServer,
    ) => {
      controller.abort();
      gate.release();
      await settledCause(pending);
      await server?.drainRequests();
      classification.mockRestore();
    },
  };
};

it.for(["zip", "directory"] as const)(
  "stops after classifying a %s path when the MCP caller cancels",
  async (format, { mcp, onTestFinished }) => {
    const root = await createTestTempDirectory("rea-artifact-kind-cancel-");
    const path = format === "zip" ? join(root, "fixture.zip") : root;
    if (format === "zip")
      await fs.writeFile(
        path,
        await createSingleEntryZip("member.txt", "data"),
      );
    else await fs.writeFile(join(path, "member.txt"), "data");

    const session = await artifactSession.createArtifactBinarySession({});
    ownArtifactSession(session, onTestFinished);
    const server = createServer({ kind: "session", session });
    server.enableRequestTracking();
    const client = await mcp.connect(server);
    const before = session.recordsForAnalysis().length;
    const { controller, gate, finish } = await holdClassification(path);
    const createPathInspection = artifactSession.createArtifactPathInspection;
    const beginInspection = vi.fn<(format: "zip" | "directory") => void>();
    const factory = vi
      .spyOn(artifactSession, "createArtifactPathInspection")
      .mockImplementation((...args) => {
        const inspection = createPathInspection(...args);
        return {
          createArtifactBinarySession: (...options) => {
            beginInspection("zip");
            return inspection.createArtifactBinarySession(...options);
          },
          inspectArtifactDirectory: (...options) => {
            beginInspection("directory");
            return inspection.inspectArtifactDirectory(...options);
          },
        };
      });

    const request = {
      name: "inspect_artifact",
      arguments: { path, detail: "complete" },
    };
    const observed = observeToolCall(request.name, { kind: "none" });
    const outcome = client
      .callTool(request, { signal: controller.signal })
      .then(
        () => "completed",
        () => "cancelled",
      );
    try {
      await gate.reached(outcome, "selected artifact path classification");
      controller.abort();
      await observed.cancelled(server.drainRequests(), request.name);
      gate.release();
      await observed.settled(server.drainRequests(), request.name);
      await expect(outcome).resolves.toBe("cancelled");
      expect(beginInspection).not.toHaveBeenCalled();
      expect(observed.replies).toEqual([]);
      expect(session.recordsForAnalysis()).toHaveLength(before);

      await expect(client.ping()).resolves.toEqual({});
      const retried = evidenceResult(
        await client.callTool(request),
        artifactInspectionResultSchema,
      );
      expect(retried.subject.root_format).toBe(format);
      expect(beginInspection).toHaveBeenCalledExactlyOnceWith(format);
    } finally {
      await finish(outcome, server);
      observed.restore();
      factory.mockRestore();
      await mcp.close();
    }
  },
);

it("stops direct analysis after classifying a cancelled directory path", async () => {
  const path = await createTestTempDirectory(
    "rea-direct-artifact-kind-cancel-",
  );
  await fs.writeFile(join(path, "member.txt"), "data");
  const inspection = artifactSession.createArtifactPathInspection({});
  const inspectArtifactDirectory = vi.fn(inspection.inspectArtifactDirectory);
  const unexpectedSession = () => {
    throw new Error("Expected the artifact session");
  };
  const { controller, gate, finish } = await holdClassification(path);
  const outcome = runProviderAnalysis(
    {
      ...inspection,
      inspectArtifactDirectory,
      readConfiguration: () => parseConfig({}),
      createBinarySession: unexpectedSession,
      createNativeDispatchBinarySession: unexpectedSession,
      createNativeBinarySession: unexpectedSession,
      createManagedBinarySession: unexpectedSession,
    },
    path,
    "inspect_artifact",
    {},
    undefined,
    controller.signal,
  );
  try {
    await gate.reached(outcome, "direct artifact directory classification");
    controller.abort();
    gate.release();
    const result = await outcome;
    expect(inspectArtifactDirectory).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", operation: "inspect_artifact" },
    });
  } finally {
    await finish(outcome);
  }
});
