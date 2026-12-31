import { listenOnLoopback } from "../../tests/support/listenOnLoopback.js";
import { expect, it, onTestFinished } from "vitest";
import { startFakeCdpBrowser } from "../../tests/fixtures/fakeCdpBrowser.js";
import {
  phaseArrival,
  phaseGate,
} from "../../tests/support/lifecycleHarness.js";
import { createServer, type ServerResponse } from "node:http";

import { createBrowserObservationProvider } from "../composition/browserObservation.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { analyzeWebBundleInputSchema } from "../domain/webBundleAnalysis.js";
import { WebBundleAnalysisAdmission } from "./IsolatedWebBundleAnalyzer.js";
import { CdpBrowserProvider } from "./CdpBrowserProvider.js";
import {
  inspectWebPageInputSchema,
  listBrowserTargetsInputSchema,
} from "../domain/browserObservation.js";
import { observeWebSessionInputSchema } from "../domain/browserSession.js";
import { discoverWebMcpToolsInputSchema } from "../domain/webMcpDiscovery.js";
import { captureWebScreenshotInputSchema } from "../domain/webScreenshot.js";

const bundleInput = (endpoint: string) =>
  analyzeWebBundleInputSchema.parse({
    cdp_endpoint: endpoint,
    target_id: "page-1",
    include_script_sources: true,
  });

const assertSettled = (outcomes: PromiseSettledResult<unknown>[]) => {
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === "rejected" ? [outcome.reason as unknown] : [],
  );
  if (failures.length > 0)
    throw new AggregateError(failures, "Browser admission cleanup failed");
};

it.each([
  {
    name: "shares a capture limit when browser providers use one admission",
    shared: true,
  },
  {
    name: "does not share a capture limit across browser providers",
    shared: false,
  },
])("$name", async ({ shared }) => {
  const admission = shared ? new WebBundleAnalysisAdmission() : undefined;
  const discovery = phaseGate<string>();
  const busy = await startFakeCdpBrowser({
    discoveryGate: discovery,
    malformedDiscovery: true,
  });
  onTestFinished(() => busy.close());
  const probe = await startFakeCdpBrowser({ malformedDiscovery: true });
  onTestFinished(() => probe.close());
  const first = createBrowserObservationProvider(admission);
  const second = createBrowserObservationProvider(admission);
  const pending = first.analyzeBundle(bundleInput(busy.endpoint));
  const attempt = () => second.analyzeBundle(bundleInput(probe.endpoint));
  const discoveryFailure = {
    ok: false,
    error: {
      _tag: "BrowserObservationError",
      reason: "invalid_endpoint_response",
    },
  };
  try {
    expect(await discovery.reached(pending, "first bundle discovery")).toBe(
      "/json/version",
    );
    const result = await attempt();
    if (shared) {
      if (result.ok) throw new Error("expected the shared admission to refuse");
      expect(projectAnalysisError(result.error)).toMatchObject({
        code: "resource_constraint",
        details: {
          resource: "capacity",
          reported_limits: { concurrent_web_bundle_analyses: 1 },
        },
      });
      expect(probe.httpRequests).toHaveLength(0);
    } else expect(result).toMatchObject(discoveryFailure);
    discovery.release();
    await expect(pending).resolves.toMatchObject(discoveryFailure);
    if (shared)
      await expect(attempt()).resolves.toMatchObject(discoveryFailure);
    expect(probe.httpRequests.map(({ url }) => url)).toEqual(["/json/version"]);
  } finally {
    discovery.release();
    const settled = await Promise.allSettled([pending]);
    const closed = await Promise.allSettled([
      first.close?.(),
      second.close?.(),
    ]);
    assertSettled([...settled, ...closed]);
  }
});

it.each(["complete", "cancelled"] as const)(
  "drains admitted HTTP discovery (%s) and refuses new work once provider shutdown starts",
  async (outcome) => {
    let requests = 0;
    let held: ServerResponse | undefined;
    const seen = phaseArrival<ServerResponse>();
    const server = createServer((request, response) => {
      requests += 1;
      if (request.url === "/json/list" && held === undefined) {
        held = response;
        seen.arrive(response);
      } else if (request.url === "/json/list") response.end("[]");
      else
        response.end(
          JSON.stringify({
            Browser: "fixture",
            "Protocol-Version": "1.3",
            "User-Agent": "fixture",
            "V8-Version": "fixture",
            "WebKit-Version": "fixture",
            webSocketDebuggerUrl:
              endpoint.replace("http:", "ws:") + "/devtools/browser/fixture",
          }),
        );
    });
    const address = await listenOnLoopback(server);
    const endpoint = `http://127.0.0.1:${address.port}`;
    const provider = new CdpBrowserProvider();
    const selected = listBrowserTargetsInputSchema.parse({
      cdp_endpoint: endpoint,
    });
    const target = { cdp_endpoint: endpoint, target_id: "page-1" };
    const lateRequests = [
      () => provider.listTargets(selected),
      () => provider.inspectPage(inspectWebPageInputSchema.parse(target)),
      () => provider.analyzeBundle(analyzeWebBundleInputSchema.parse(target)),
      () => provider.observeSession(observeWebSessionInputSchema.parse(target)),
      () =>
        provider.discoverWebMcpTools(
          discoverWebMcpToolsInputSchema.parse(target),
        ),
      () =>
        provider.captureScreenshot(
          captureWebScreenshotInputSchema.parse(target),
        ),
    ];
    const expectClosed = async () => {
      for (const request of lateRequests)
        await expect(request()).resolves.toMatchObject({
          ok: false,
          error: {
            _tag: "ProviderAdapterError",
            diagnostics: { reason: "provider_closed" },
          },
        });
      expect(requests).toBe(2);
    };
    const controller = new AbortController();
    const reason = { caller: "cancel discovery during provider shutdown" };
    const pending = provider.listTargets(selected, {
      signal: controller.signal,
    });
    let closing: Promise<void> | undefined;
    try {
      const listing = await seen.reached(pending, "target list discovery");
      let closed = false;
      closing = provider.close().then(() => {
        closed = true;
      });
      await expectClosed();
      expect(closed).toBe(false);
      if (outcome === "cancelled") controller.abort(reason);
      else listing.end("[]");
      const result = await pending;
      if (outcome === "complete")
        expect(result).toMatchObject({ ok: true, value: { targets: [] } });
      else {
        if (result.ok) throw new Error("Expected caller cancellation");
        expect(result.error).toMatchObject({ _tag: "AnalysisCancelledError" });
        expect(result.error.cause).toBe(reason);
      }
      await closing;
      await expectClosed();
    } finally {
      if (held && !held.writableEnded && !held.destroyed) held.end("[]");
      const work = await Promise.allSettled([pending, closing]);
      const cleanup = await Promise.allSettled([
        provider.close(),
        new Promise<void>((resolve, reject) => {
          server.close((error) =>
            error === undefined ? resolve() : reject(error),
          );
          server.closeAllConnections();
        }),
      ]);
      assertSettled([...work, ...cleanup]);
    }
  },
);
