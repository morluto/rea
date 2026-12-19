import { createHash } from "node:crypto";
import { resolve } from "node:path";

import { expect, it, onTestFinished } from "vitest";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { toolContract } from "../../../src/contracts/toolContracts.js";
import { awaitAcknowledgement } from "../../fixtures/lifecycleAcknowledgement.js";
import {
  createApplicationMcpHarness,
  type ApplicationMcpHarness,
} from "../../fixtures/applicationMcpHarness.js";
import { waitFor } from "../../support/testWait.js";

import { analysisErrorProjectionSchema } from "../../../src/domain/analysisErrorProjectionSchema.js";
import { parseEvidence } from "../../../src/domain/evidence.js";
import { webBundleAcquisitionPartialObservationSchema } from "../../../src/domain/webBundleAnalysis.js";
import { startSourceMapCancellationBrowser } from "../../fixtures/browserSourceMapCancellation.js";
import { processTest } from "../../support/process/processFixture.js";

processTest.skipIf(process.platform === "win32")(
  "retains a completed source map and capture exclusions when the next fetch is cancelled",
  async ({ processes }) => {
    const { browser, mapText, completedMapPath, secondRequest, close } =
      await startSourceMapCancellationBrowser();
    const child = processes.spawn(
      process.execPath,
      [
        resolve("scripts/rea.mjs"),
        "analyze-web-bundle",
        browser.endpoint,
        "allowed-page",
        "--allowed-origins",
        browser.allowedOrigin,
        "--observation-ms",
        "0",
        "--fetch-source-maps",
        "--json",
      ],
      { env: { PATH: process.env.PATH ?? "" } },
    );
    child.stdin.end();
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const exited = new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolveExit({ code, signal }));
    });
    const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try {
      const pendingMapPath = await Promise.race([
        secondRequest,
        exited.then(({ code, signal }) => {
          throw new Error(
            `CLI exited before second map request (${String(code)}, ${String(signal)}): ${stderr}`,
          );
        }),
      ]);
      const retainedMapPath = await completedMapPath;
      expect([retainedMapPath, pendingMapPath].sort()).toEqual([
        "/first.js.map",
        "/second.js.map",
      ]);
      expect(child.kill("SIGINT")).toBe(true);
      expect(await exited, stderr).toEqual({ code: 130, signal: null });
      const failure = analysisErrorProjectionSchema.parse(JSON.parse(stdout));
      expect(failure.code).toBe("cancelled");
      const partial = parseEvidence(failure.details?.partial_observation);
      expect(partial.operation).toBe("analyze_web_bundle");
      const acquisition = webBundleAcquisitionPartialObservationSchema.parse(
        partial.normalized_result,
      );
      expect(acquisition.analysis_status).toBe("not_performed");
      expect(
        acquisition.source_maps,
        JSON.stringify(acquisition.source_maps),
      ).toMatchObject({
        status: "partial",
        requested: 2,
        processed: 1,
        excluded: [
          { section: "source_maps", reason: "disallowed_origin", count: 1 },
        ],
        items: [
          {
            status: "included",
            declared_url: `${browser.allowedOrigin}${retainedMapPath}`,
            artifact: {
              text: mapText,
              sha256: createHash("sha256").update(mapText).digest("hex"),
            },
          },
        ],
      });
      expect(acquisition.inspection.completeness.excluded).toContainEqual({
        section: "source_maps",
        reason: "disallowed_origin",
        count: 1,
      });
      expect(JSON.stringify(partial)).not.toContain("outside.example.test");
      expect(browser.activeConnectionCount()).toBe(0);
      expect(
        browser.httpRequests
          .filter(({ url }) => url.endsWith(".map"))
          .map(({ url }) => url),
      ).toEqual([retainedMapPath, pendingMapPath]);
    } finally {
      clearTimeout(deadline);
      child.kill("SIGTERM");
      await close();
    }
  },
);

it("retains completed source maps through MCP cancellation for later Evidence retrieval", async () => {
  const {
    browser,
    mapText,
    completedMapPath,
    secondRequest,
    releasePendingResponse,
    close,
  } = await startSourceMapCancellationBrowser();
  const controller = new AbortController();
  let harness: ApplicationMcpHarness | undefined;
  onTestFinished(async () => {
    controller.abort();
    releasePendingResponse();
    try {
      await harness?.close();
    } finally {
      await close();
    }
  });
  const connected = await createApplicationMcpHarness({
    serverOptions: { browserObservation: new CdpBrowserProvider() },
  });
  harness = connected;

  const call = connected.client.callTool(
    {
      name: "analyze_web_bundle",
      arguments: {
        cdp_endpoint: browser.endpoint,
        allowed_origins: [browser.allowedOrigin],
        target_id: "allowed-page",
        observation_ms: 0,
        fetch_source_maps: true,
      },
    },
    { signal: controller.signal },
  );
  await awaitAcknowledgement(secondRequest, call, "second source-map request");
  const retainedMapPath = await completedMapPath;
  controller.abort(new Error("Caller cancelled after the first map"));
  await expect(call).rejects.toMatchObject({
    code: "REQUEST_TIMEOUT",
    message: expect.stringContaining("Caller cancelled after the first map"),
  });

  const evidence = await waitFor(async () => {
    const reply = await connected.client.callTool({
      name: "get_evidence_bundle",
      arguments: { detail: "complete" },
    });
    expect(reply.isError, JSON.stringify(reply.content)).not.toBe(true);
    const bundle = toolContract("get_evidence_bundle").outputSchema.parse(
      reply.structuredContent,
    ).result;
    if ("kind" in bundle) throw new Error("Expected complete Evidence bundle");
    const records = bundle.records.filter(
      ({ operation }) => operation === "analyze_web_bundle",
    );
    expect(records).toHaveLength(1);
    const record = records[0];
    if (record === undefined) throw new Error("Expected retained acquisition");
    return record;
  });
  const acquisition = webBundleAcquisitionPartialObservationSchema.parse(
    evidence.normalized_result,
  );
  expect(acquisition.analysis_status).toBe("not_performed");
  expect(acquisition.source_maps).toMatchObject({
    status: "partial",
    requested: 2,
    processed: 1,
    items: [
      {
        status: "included",
        declared_url: `${browser.allowedOrigin}${retainedMapPath}`,
        artifact: {
          text: mapText,
        },
      },
    ],
  });
  expect(browser.activeConnectionCount()).toBe(0);
});
