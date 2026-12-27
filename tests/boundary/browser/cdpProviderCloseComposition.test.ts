import {
  cancelledBy,
  OwnerCancellation,
} from "../../../src/domain/analysisErrorCore.js";
import { listBrowserTargetsInputSchema } from "../../../src/domain/browserObservation.js";
import { listElectronTargetsInputSchema } from "../../../src/domain/javascript/electronObservation.js";
import { err } from "../../../src/domain/result.js";
import { analyzeWebBundleInputSchema } from "../../../src/domain/webBundleAnalysis.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";
import { phaseArrival, phaseGate } from "../../support/lifecycleHarness.js";
import { waitFor } from "../../support/testWait.js";

import { expect, it, onTestFinished, vi } from "vitest";

import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { CdpElectronProvider } from "../../../src/browser/CdpElectronProvider.js";
import { CdpTargetSessionOwner } from "../../../src/browser/CdpTargetSessionOwner.js";
import { ElectronFileScope } from "../../../src/browser/ElectronFileScope.js";
import { IsolatedWebBundleAnalyzer } from "../../../src/browser/IsolatedWebBundleAnalyzer.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { releaseOwnedCleanup } from "../../support/cleanupRelease.js";
import {
  ArtifactResourceScope,
  ArtifactResourceRetryFailure,
} from "../../../src/resources/index.js";

const cleanupFailure = (resource: string) =>
  new ProviderCleanupError(
    "fixture",
    [resource],
    { reason: `${resource} remains owned` },
    { operation: "fixture_close" },
  );

const providers = [
  {
    name: "CdpBrowserProvider",
    providerId: "rea-cdp-browser",
    operation: "analyze_web_bundle",
    create: () => new CdpBrowserProvider(),
    failSecondClose: (cause: unknown) =>
      vi
        .spyOn(IsolatedWebBundleAnalyzer.prototype, "close")
        .mockRejectedValueOnce(cause),
  },
  {
    name: "CdpElectronProvider",
    providerId: "rea-cdp-electron",
    operation: "inspect_electron_page",
    create: () => new CdpElectronProvider(),
    failSecondClose: (cause: unknown) =>
      vi
        .spyOn(ElectronFileScope.prototype, "retryCleanup")
        .mockRejectedValueOnce(cause),
  },
] as const;

it.each(
  providers.flatMap((provider) =>
    (["owned", "untyped"] as const).map((secondary) => ({
      ...provider,
      secondary,
    })),
  ),
)(
  "$name reports both close failures with an $secondary secondary cause",
  async ({ providerId, operation, create, failSecondClose, secondary }) => {
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const transport = cleanupFailure("transport-handle");
    const second =
      secondary === "owned"
        ? cleanupFailure("second-handle")
        : new Error("untyped close failure");
    vi.spyOn(CdpTargetSessionOwner.prototype, "close").mockRejectedValueOnce(
      transport,
    );
    failSecondClose(second);
    const provider = create();

    const composite = await provider.close().catch((cause: unknown) => cause);

    if (!(composite instanceof ProviderCleanupError))
      throw new Error("Expected a provider cleanup failure");
    expect(composite).toMatchObject({
      providerId,
      operation,
      cleanupIncomplete: true,
      cleanupResources:
        secondary === "owned"
          ? ["transport-handle", "second-handle"]
          : ["transport-handle"],
    });
    expect(composite.cause).toBeInstanceOf(AggregateError);
    expect((composite.cause as AggregateError).errors).toEqual([
      transport,
      second,
    ]);

    releaseOwnedCleanup(transport);
    if (second instanceof ProviderCleanupError) {
      expect(composite.cleanupIncomplete).toBe(true);
      releaseOwnedCleanup(second);
    }
    expect(composite.cleanupIncomplete).toBe(false);
  },
);

it.each(providers)(
  "$name drains all admitted lists, rejects new work and shares a retryable close",
  async ({ create, providerId }) => {
    const provider = create();
    const refused = cleanupFailure("transport-handle");
    const release = vi
      .spyOn(CdpTargetSessionOwner.prototype, "close")
      .mockRejectedValueOnce(refused);
    const list = (endpoint: string) => {
      const input = { cdp_endpoint: endpoint };
      return provider instanceof CdpBrowserProvider
        ? provider.listTargets(listBrowserTargetsInputSchema.parse(input))
        : provider.listTargets(listElectronTargetsInputSchema.parse(input));
    };
    const operation =
      provider instanceof CdpBrowserProvider
        ? "list_browser_targets"
        : "list_electron_targets";
    const open = async () => {
      const discovery = phaseGate<string>();
      const host = await startFakeCdpBrowser({ discoveryGate: discovery });
      const pending = list(host.endpoint);
      onTestFinished(async () => {
        discovery.release();
        await pending;
        await host.close();
      });
      await discovery.reached(pending, "active target discovery");
      return {
        pending,
        endpoint: host.endpoint,
        finish: () => discovery.release(),
      };
    };
    onTestFinished(async () => {
      vi.restoreAllMocks();
      releaseOwnedCleanup(refused);
      await provider.close();
    });
    const first = await open();
    const second = await open();
    const closed = {
      ok: false,
      error: {
        _tag: "ProviderAdapterError",
        providerId,
        operation,
        diagnostics: { reason: "provider_closed" },
      },
    };
    const closing = Promise.allSettled([provider.close(), provider.close()]);
    first.finish();
    await expect(first.pending).resolves.toMatchObject({ ok: true });
    expect(release).not.toHaveBeenCalled();
    await expect(list(first.endpoint)).resolves.toMatchObject(closed);
    second.finish();
    await expect(second.pending).resolves.toMatchObject({ ok: true });
    const rejected = { status: "rejected", reason: refused };
    expect(await closing).toEqual([rejected, rejected]);
    expect(release).toHaveBeenCalledTimes(1);
    await expect(list(first.endpoint)).resolves.toMatchObject(closed);
    await Promise.all([provider.close(), provider.close()]);
    await provider.close();
    expect(release).toHaveBeenCalledTimes(2);
  },
);

it("starts analyzer cancellation before waiting for its active provider operation", async () => {
  const analysis = phaseGate<
    void,
    Awaited<ReturnType<IsolatedWebBundleAnalyzer["analyze"]>>
  >();
  const closeEntered = phaseArrival();
  const cancelled = err(
    cancelledBy("analyze_web_bundle", OwnerCancellation.ownerClosed),
  );
  const originalClose = IsolatedWebBundleAnalyzer.prototype.close;
  vi.spyOn(IsolatedWebBundleAnalyzer.prototype, "analyze").mockImplementation(
    () => analysis.hold(),
  );
  vi.spyOn(IsolatedWebBundleAnalyzer.prototype, "close").mockImplementation(
    async function (this: IsolatedWebBundleAnalyzer) {
      closeEntered.arrive();
      analysis.release(cancelled);
      await originalClose.call(this);
    },
  );
  const browser = await startFakeCdpBrowser();
  const provider = new CdpBrowserProvider();
  const pending = provider.analyzeBundle(
    analyzeWebBundleInputSchema.parse({
      ...browser.approvedPage,
      include_script_sources: true,
      fetch_source_maps: false,
      observation_ms: 0,
    }),
  );
  let closing: Promise<void> | undefined;
  try {
    await analysis.reached(pending, "active bundle analysis");
    closing = provider.close();
    await closeEntered.reached(closing, "analyzer cancellation");
    expect(await pending).toBe(cancelled);
    await closing;
    const methods = browser.commands.map(({ method }) => method);
    expect(methods).not.toContain("Target.closeTarget");
    expect(methods).not.toContain("Browser.close");
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
    expect((await fetch(browser.endpoint + "/json/version")).ok).toBe(true);
  } finally {
    analysis.release(cancelled);
    await Promise.allSettled([
      pending,
      ...(closing === undefined ? [] : [closing]),
    ]);
    try {
      await provider.close();
    } finally {
      await browser.close();
      vi.restoreAllMocks();
    }
  }
});

it("keeps file cleanup ownership until every failed close is released", async () => {
  const files = new ArtifactResourceScope();
  const retry = ArtifactResourceScope.prototype.retryCleanup;
  let denyFileClose = true;
  files.retain({
    kind: "lease",
    resource: "page.html",
    lease: {
      async release() {
        if (denyFileClose) throw new Error("file close denied");
      },
    },
  });
  const raw = await retry.call(files).catch((cause: unknown) => cause);
  expect(raw).toBeInstanceOf(ArtifactResourceRetryFailure);
  const transport = cleanupFailure("transport-handle");
  vi.spyOn(CdpTargetSessionOwner.prototype, "close").mockRejectedValueOnce(
    transport,
  );
  vi.spyOn(
    ArtifactResourceScope.prototype,
    "retryCleanup",
  ).mockRejectedValueOnce(raw);
  const provider = new CdpBrowserProvider();
  try {
    const combined = await provider.close().catch((cause: unknown) => cause);
    if (!(combined instanceof ProviderCleanupError))
      throw new Error("Expected combined cleanup failure");
    expect(combined.cleanupResources).toEqual(
      expect.arrayContaining(["transport-handle", "page.html"]),
    );
    releaseOwnedCleanup(transport);
    expect(combined.cleanupIncomplete).toBe(true);
    denyFileClose = false;
    await retry.call(files);
    expect(combined.cleanupIncomplete).toBe(false);
    expect(combined.cleanupResources).toEqual([]);
  } finally {
    denyFileClose = false;
    releaseOwnedCleanup(transport);
    await retry.call(files);
    try {
      await provider.close();
    } finally {
      vi.restoreAllMocks();
    }
  }
});
