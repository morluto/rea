import { createDeferred } from "../../fixtures/deferred.js";
import { expect, it, onTestFinished, vi } from "vitest";
import { CdpConnection } from "../../../src/browser/CdpConnection.js";
import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { observeWebSessionInputSchema } from "../../../src/domain/browserSession.js";
import { startFakeCdpBrowser } from "../../fixtures/fakeCdpBrowser.js";

vi.mock("../../../src/domain/webRuntime.js", async (importOriginal) => {
  const domain =
    await importOriginal<typeof import("../../../src/domain/webRuntime.js")>();
  return {
    ...domain,
    WEB_RUNTIME_LIMITS: {
      ...domain.WEB_RUNTIME_LIMITS,
      retainedEventBytes: 128,
    },
  };
});

it.each([1, 2])(
  "refuses active document identity retention at progress stage %s before reporting a complete session",
  async (stage) => {
    const delivered = createDeferred<void>();
    const onEvent = CdpConnection.prototype.onEvent;
    const delivery = vi
      .spyOn(CdpConnection.prototype, "onEvent")
      .mockImplementation(function (this: CdpConnection, listener) {
        return onEvent.call(this, (event) => {
          listener(event);
          if (event.registered?.method === "Network.requestWillBeSent")
            delivered.resolve();
        });
      });
    const browser = await startFakeCdpBrowser({ commandEvents: () => [] });
    const provider = new CdpBrowserProvider();
    onTestFinished(async () => {
      delivery.mockRestore();
      await provider.close();
      await browser.close();
    });
    const result = await provider.observeSession(
      observeWebSessionInputSchema.parse({
        cdp_endpoint: browser.endpoint,
        target_id: "allowed-page",
        allowed_origins: [browser.allowedOrigin],
        observation_ms: 5,
      }),
      {
        signal: AbortSignal.timeout(2_000),
        progress: {
          report: async (update) => {
            if (update.completed === stage) {
              browser.emitEvent({
                method: "Network.requestWillBeSent",
                sessionId: "session-1",
                params: {
                  requestId: "r".repeat(128),
                  type: "Document",
                  frameId: "frame-main",
                  loaderId: "loader",
                  timestamp: 100,
                  request: {
                    url: `${browser.allowedOrigin}/page`,
                    method: "GET",
                  },
                },
              });
              await delivered.promise;
            }
          },
        },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      error: {
        _tag: "BrowserObservationError",
        reason: "payload_limit",
        detail: expect.stringContaining("Active document request identities"),
      },
    });
    expect(browser.commands.map(({ method }) => method)).toContain(
      "Target.detachFromTarget",
    );
  },
);
