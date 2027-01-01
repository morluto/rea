import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";

import { CdpBrowserProvider } from "../../../src/browser/CdpBrowserProvider.js";
import { observeWebSessionInputSchema } from "../../../src/domain/browserSession.js";
import {
  startFakeCdpBrowser,
  type FakeOptions,
} from "../../fixtures/fakeCdpBrowser.js";
import {
  expectResultError,
  expectResultValue,
} from "../../support/expectResultValue.js";
import { frameNavigated, trackBrowser } from "./cdpBrowserProvider.support.js";

const LONG_WINDOW_MS = 3_000_000_000;

const observe = async (
  browserOptions: Parameters<typeof startFakeCdpBrowser>[0],
  observationMs: number,
  options?: Parameters<CdpBrowserProvider["observeSession"]>[1],
) => {
  const browser = await startFakeCdpBrowser(browserOptions);
  trackBrowser(browser);
  const provider = new CdpBrowserProvider();
  try {
    const result = await provider.observeSession(
      observeWebSessionInputSchema.parse({
        ...browser.approvedPage,
        observation_ms: observationMs,
      }),
      options,
    );
    await expect.poll(() => browser.activeConnectionCount()).toBe(0);
    return { browser, result };
  } finally {
    await provider.close();
  }
};

const whenArmed = (action: () => void) => ({
  async report(update: { readonly phase: string; readonly completed: number }) {
    if (update.phase === "browser_observation" && update.completed === 1)
      action();
  },
});

const crashAfter = (event: string): FakeOptions => ({
  eventsBeforeReply: [event],
  commandEvents: ({ method, sessionId }) =>
    method === event
      ? [
          {
            method: "Inspector.targetCrashed",
            ...(sessionId === undefined ? {} : { sessionId }),
            params: {},
          },
        ]
      : undefined,
});

it.each([
  ["at the armed handshake", 0],
  ["while a long observation waits", 150],
])("preserves the caller's cancellation %s", async (_when, delayMs) => {
  const controller = new AbortController();
  const reason = { stop: "long observation" };
  const abort = () => controller.abort(reason);
  const { result } = await observe({}, LONG_WINDOW_MS, {
    signal: controller.signal,
    progress: whenArmed(() => {
      if (delayMs === 0) abort();
      else setTimeout(abort, delayMs);
    }),
  });
  const error = expectResultError(result);
  expect(error).toMatchObject({ _tag: "AnalysisCancelledError" });
  expect(error.cause).toBe(reason);
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("does not retain a caller listener when the target ends before the wait starts", async () => {
  const controller = new AbortController();
  const { result } = await observe(
    {
      eventsBeforeReply: ["Page.setLifecycleEventsEnabled"],
      commandEvents: ({ method, sessionId }) =>
        method === "Page.setLifecycleEventsEnabled"
          ? [
              {
                method: "Page.frameNavigated",
                ...(sessionId === undefined ? {} : { sessionId }),
                params: {
                  frame: { id: "frame-main", url: "https://outside.test/" },
                },
              },
            ]
          : undefined,
    },
    LONG_WINDOW_MS,
    { signal: controller.signal },
  );
  if (!result.ok) throw result.error;
  expect(result.value.window).toMatchObject({
    requested_ms: 3_000_000_000,
    end_reason: "target_left_scope",
  });
  expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("retains incomplete navigation facts without rejecting the target scope", async () => {
  const { browser, result } = await observe(
    {
      eventsBeforeReply: ["Page.setLifecycleEventsEnabled"],
      commandEvents: (command, origin) => {
        if (command.method !== "Page.setLifecycleEventsEnabled")
          return undefined;
        return [
          frameNavigated(command, {
            id: "frame-main",
            loaderId: "numeric-fragment",
            url: `${origin}/first`,
            urlFragment: 7,
          }),
          frameNavigated(command, {
            id: "frame-main",
            loaderId: "unprefixed-fragment",
            url: `${origin}/second`,
            urlFragment: "bad-fragment",
          }),
          {
            method: "Page.navigatedWithinDocument",
            sessionId: command.sessionId,
            params: { frameId: "frame-main" },
          },
          {
            method: "Network.requestWillBeSent",
            sessionId: command.sessionId,
            params: {
              frameId: "frame-main",
              requestId: "missing-destination",
              type: "Document",
              redirectResponse: { url: `${origin}/prior`, status: 302 },
              request: {},
            },
          },
        ];
      },
    },
    1,
  );
  if (!result.ok) throw result.error;
  expect(result.value.window.end_reason).toBe("window_elapsed");
  expect(result.value.timeline).toEqual([
    expect.objectContaining({
      type: "navigation_committed",
      loader_id: "numeric-fragment",
      url: null,
      destination_scope: "approved",
    }),
    expect.objectContaining({
      type: "navigation_committed",
      loader_id: "unprefixed-fragment",
      url: null,
      destination_scope: "approved",
    }),
    expect.objectContaining({
      type: "same_document_navigation",
      url: null,
    }),
    expect.objectContaining({
      type: "redirect",
      request_id: "missing-destination",
      url: null,
      redirect_response: {
        url: `${browser.allowedOrigin}/prior`,
        scope: "approved",
        status: 302,
      },
    }),
  ]);
  expect(result.value.completeness.excluded).toContainEqual({
    section: "timeline",
    reason: "invalid_protocol_value",
    count: 4,
  });
  expect(result.value.completeness.policy_filtered_sections).toEqual([]);
});

it("ends the window when a malformed commit still identifies a foreign origin", async () => {
  const { result } = await observe(
    {
      eventsBeforeReply: ["Page.setLifecycleEventsEnabled"],
      commandEvents: (command) =>
        command.method === "Page.setLifecycleEventsEnabled"
          ? [
              frameNavigated(command, {
                id: "frame-main",
                url: "https://foreign.test/",
                urlFragment: "bad-fragment",
              }),
            ]
          : undefined,
    },
    1,
  );
  if (!result.ok) throw result.error;
  expect(result.value.window.end_reason).toBe("target_left_scope");
  expect(result.value.target.final_url).toBeNull();
  expect(result.value.timeline).toEqual([
    expect.objectContaining({
      type: "navigation_committed",
      url: null,
      destination_scope: "outside_policy",
    }),
  ]);
  expect(result.value.completeness.excluded).toEqual(
    expect.arrayContaining([
      { section: "timeline", reason: "invalid_protocol_value", count: 1 },
      { section: "timeline", reason: "out_of_target_scope", count: 1 },
    ]),
  );
});

it.each([
  {
    name: "approved URL",
    frame: (origin: string) => ({
      url: `${origin}/final?token=visible`,
      urlFragment: "#location",
    }),
    finalUrl: (origin: string) => `${origin}/final?token=visible#location`,
    endReason: "window_elapsed",
    exclusions: [],
  },
  {
    name: "approved origin with an invalid fragment",
    frame: (origin: string) => ({ url: `${origin}/final`, urlFragment: 7 }),
    finalUrl: () => null,
    endReason: "window_elapsed",
    exclusions: ["invalid_protocol_value"],
  },
  {
    name: "foreign origin with an invalid fragment",
    frame: () => ({
      url: "https://foreign.test/final",
      urlFragment: "bad-fragment",
    }),
    finalUrl: () => null,
    endReason: "target_left_scope",
    exclusions: ["invalid_protocol_value", "out_of_target_scope"],
  },
  {
    name: "missing URL",
    frame: () => ({ urlFragment: "#location" }),
    finalUrl: () => null,
    endReason: "window_elapsed",
    exclusions: ["invalid_protocol_value"],
  },
])(
  "uses the final frame-tree evidence for $name",
  async ({ frame, finalUrl, endReason, exclusions }) => {
    const { browser, result } = await observe(
      {
        commandResult: ({ method }, origin, reads) =>
          method === "Page.getFrameTree" && reads > 1
            ? { frameTree: { frame: { id: "frame-main", ...frame(origin) } } }
            : undefined,
      },
      1,
    );
    if (!result.ok) throw result.error;
    expect(result.value.target.final_url).toBe(finalUrl(browser.allowedOrigin));
    expect(result.value.window.end_reason).toBe(endReason);
    expect(
      result.value.completeness.excluded.filter(
        ({ section }) => section === "timeline",
      ),
    ).toEqual(
      exclusions.map((reason) => ({ section: "timeline", reason, count: 1 })),
    );
    expect(result.value.completeness.policy_filtered_sections).toEqual(
      endReason === "target_left_scope" ? ["timeline"] : [],
    );
  },
);

describe("CdpBrowserProvider navigation timeline", () => {
  it.each(["outside_policy", "target_detached"] as const)(
    "settles and releases a long wait after %s",
    async (sessionTimeline) => {
      const { browser, result } = await observe(
        { sessionTimeline },
        LONG_WINDOW_MS,
      );
      if (!result.ok) throw result.error;
      expect(result.value.window.end_reason).toBe(
        sessionTimeline === "outside_policy"
          ? "target_left_scope"
          : "session_detached",
      );
      if (sessionTimeline === "outside_policy") {
        expect(result.value.target.final_url).toBeNull();
        expect(result.value.timeline.at(-1)).toMatchObject({
          type: "redirect",
          request_id: "document-request",
          url: null,
          destination_scope: "outside_policy",
          redirect_response: {
            url: `${browser.allowedOrigin}/reloaded?token=session-secret`,
            status: 302,
            scope: "approved",
          },
        });
        expect(result.value.completeness).toMatchObject({
          status: "policy_filtered",
          policy_filtered_sections: ["timeline"],
          excluded: [
            { section: "timeline", reason: "out_of_target_scope", count: 1 },
          ],
        });
        expect(JSON.stringify(result.value)).not.toContain(
          "private.example.test",
        );
      } else {
        expect(result.value.timeline.at(-1)).toMatchObject({
          type: "session_detached",
          detail: "session_detached",
          timestamp: null,
        });
        expect(result.value.timeline).not.toContainEqual(
          expect.objectContaining({ type: "target_terminated" }),
        );
        expect(result.value.limitations).toContainEqual(
          expect.stringMatching(
            /Buffered events.*unknown timing.*context only.*do not establish.*observation window/iu,
          ),
        );
      }
    },
  );
  it("returns every event of a long session timeline without truncating it", async () => {
    const timestamps = Array.from({ length: 2_001 }, (_, index) => index + 1);
    const { result } = await observe(
      {
        pageScopedVersionWebSocket: true,
        omitTargetWebSocket: true,
        eventsBeforeReply: ["Page.setLifecycleEventsEnabled"],
        commandEvents: (command) =>
          command.method === "Page.setLifecycleEventsEnabled"
            ? timestamps.map((timestamp) => ({
                method: "Page.lifecycleEvent",
                sessionId: command.sessionId,
                params: {
                  frameId: "frame-main",
                  name: "networkIdle",
                  timestamp,
                },
              }))
            : undefined,
      },
      1,
    );

    if (!result.ok) throw result.error;
    expect(
      result.value.timeline
        .filter(({ type }) => type === "lifecycle")
        .map(({ timestamp }) => timestamp),
    ).toEqual(timestamps);
    expect(result.value.completeness.truncated_sections).not.toContain(
      "timeline",
    );
  });
});

it("reports a termination observed while the final state is read after the window", async () => {
  const { result } = await observe(crashAfter("Page.getFrameTree"), 1);
  expect(expectResultValue(result).window.end_reason).toBe("target_terminated");
});

it("does not enable lifecycle events for a capture that ended before arming", async () => {
  const { browser, result } = await observe(
    crashAfter("Performance.getMetrics"),
    LONG_WINDOW_MS,
  );
  expect(expectResultValue(result).window.end_reason).toBe("target_terminated");
  expect(browser.commands.map(({ method }) => method)).not.toContain(
    "Page.setLifecycleEventsEnabled",
  );
});
