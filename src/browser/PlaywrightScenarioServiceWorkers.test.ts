import { browserObservationEndpointSchema } from "../domain/browserObservation.js";
import { expect, it, onTestFinished, vi } from "vitest";

import {
  startFakeCdpBrowser,
  type FakeOptions,
} from "../../tests/fixtures/fakeCdpBrowser.js";
import { waitFor } from "../../tests/support/testWait.js";
import { CdpConnection } from "./CdpConnection.js";
import { PlaywrightScenarioServiceWorkers } from "./PlaywrightScenarioServiceWorkers.js";

it.each([
  {
    kind: "duplicate",
    targetInfos: [
      { targetId: "target", type: "page", url: "https://allowed.test/" },
      { targetId: "target", type: "page", url: 42 },
    ],
  },
  {
    kind: "malformed duplicates",
    targetInfos: [
      { targetId: "target", type: "page" },
      { targetId: "target", type: "page", url: 42 },
    ],
  },
  { kind: "missing", targetInfos: [] },
  {
    kind: "duplicates with unconfirmed cleanup",
    targetInfos: [{ targetId: "target" }, { targetId: "target" }],
    refuseClose: true,
  },
])(
  "rejects $kind before attachment and releases the discovery socket",
  async ({ kind, targetInfos, refuseClose }) => {
    const browser = await startFakeCdpBrowser({
      commandResult: ({ method }) =>
        method === "Target.getTargets" ? { targetInfos } : undefined,
    });
    onTestFinished(() => browser.close());
    const policy = new PlaywrightScenarioServiceWorkers(
      {
        frames: () => [],
        isClosed: () => false,
        mainFrame: () => {
          throw new Error("No frame mutation expected");
        },
      },
      browserObservationEndpointSchema.parse(browser.browserWebSocketUrl),
      "target",
    );
    const close = refuseClose
      ? vi
          .spyOn(CdpConnection.prototype, "close")
          .mockRejectedValueOnce(new Error("socket close failed"))
      : undefined;
    const discoveryFailure =
      kind === "missing"
        ? { reason: "target_not_found" }
        : {
            reason: "invalid_endpoint_response",
            detail: expect.stringContaining("ambiguous"),
          };
    try {
      const failure = await policy
        .initialize()
        .catch((cause: unknown) => cause);
      if (refuseClose) {
        expect(failure).toMatchObject({
          cleanupIncomplete: true,
          cleanupPrimary: discoveryFailure,
        });
        expect(browser.activeConnectionCount()).toBe(1);
        await policy.close();
        expect(failure).toMatchObject({ cleanupIncomplete: false });
      } else {
        expect(failure).toMatchObject(discoveryFailure);
      }
      await expect.poll(() => browser.activeConnectionCount()).toBe(0);
      expect(browser.commands.map(({ method }) => method)).toEqual([
        "Browser.getVersion",
        "Target.getTargets",
      ]);
    } finally {
      close?.mockRestore();
      await policy.close();
    }
  },
);

const startPolicyFixture = async (
  wire: Pick<FakeOptions, "commandEvents" | "eventsBeforeReply"> = {},
) => {
  const browser = await startFakeCdpBrowser({
    ...wire,
    commandResult: ({ method }) => {
      switch (method) {
        case "Page.addScriptToEvaluateOnNewDocument":
          return { identifier: "policy-script" };
        case "Runtime.evaluate":
          return { result: { type: "object", value: null } };
        case "Runtime.runIfWaitingForDebugger":
        case "Target.setAutoAttach":
        case "Page.removeScriptToEvaluateOnNewDocument":
          return {};
        default:
          return undefined;
      }
    },
  });
  const frame = {
    evaluate: vi
      .fn<(expression: string) => Promise<unknown>>()
      .mockResolvedValue(null),
    isDetached: vi.fn(() => false),
    url: () => browser.allowedOrigin,
  };
  const policy = new PlaywrightScenarioServiceWorkers(
    {
      frames: () => [frame],
      isClosed: () => false,
      mainFrame: () => frame,
    },
    browserObservationEndpointSchema.parse(browser.browserWebSocketUrl),
    "allowed-page",
  );
  return { browser, policy, frame };
};

const frameSetup = [
  "Page.enable",
  "Page.addScriptToEvaluateOnNewDocument",
  "Target.setAutoAttach",
] as const;

it.each(
  frameSetup.flatMap((phase) =>
    ["current", "retiring"].map((replacement) => ({ phase, replacement })),
  ),
)(
  "retires frame setup before the $phase reply with replacement session $replacement",
  async ({ phase, replacement }) => {
    const attach = (sessionId: string) => ({
      method: "Target.attachedToTarget",
      sessionId: "session-1",
      params: { sessionId, targetInfo: { type: "iframe" } },
    });
    const turnover = [
      {
        method: "Target.detachedFromTarget",
        sessionId: "session-1",
        params: { sessionId: "retiring" },
      },
      attach(replacement),
    ];
    const { browser, policy } = await startPolicyFixture({
      eventsBeforeReply: frameSetup,
      commandEvents: ({ method, sessionId }) => {
        if (method === "Target.setAutoAttach" && sessionId === "session-1")
          return [attach("retiring")];
        if (method === phase && sessionId === "retiring")
          return turnover.splice(0);
        return [];
      },
    });
    onTestFinished(() => browser.close());
    const childCommands = () =>
      browser.commands.filter(
        ({ sessionId }) =>
          sessionId === "retiring" || sessionId === replacement,
      );
    try {
      await policy.initialize();
      await waitFor(() =>
        expect(
          childCommands().filter(({ method }) => method === "Page.enable"),
        ).toHaveLength(2),
      );
      await policy.assertBlocked();
      await policy.close();
      const setup = frameSetup.slice(0, frameSetup.indexOf(phase) + 1);
      expect(
        childCommands().map(({ sessionId, method }) => [sessionId, method]),
      ).toEqual([
        ...setup.map((method) => ["retiring", method]),
        ...frameSetup.map((method) => [replacement, method]),
        [replacement, "Runtime.runIfWaitingForDebugger"],
        [replacement, "Page.removeScriptToEvaluateOnNewDocument"],
      ]);
      await expect.poll(() => browser.activeConnectionCount()).toBe(0);
    } finally {
      await policy.close();
    }
  },
);

it("reports a malformed target event the policy listener rejected at the next policy check", async () => {
  const { browser, policy } = await startPolicyFixture();
  try {
    await policy.initialize();
    await policy.assertBlocked();
    browser.emitEvent({ method: "Target.detachedFromTarget", params: {} });
    await expect
      .poll(() =>
        policy.assertBlocked().then(
          () => "passed",
          (cause: unknown) => cause,
        ),
      )
      .toMatchObject({
        _tag: "BrowserObservationError",
        reason: "protocol_error",
        cause: expect.objectContaining({ reason: "protocol_error" }),
      });
    const beforeClose = browser.commands.length;
    await policy.close();
    expect(
      browser.commands.slice(beforeClose).map(({ method }) => method),
    ).toEqual([
      "Page.removeScriptToEvaluateOnNewDocument",
      "Runtime.evaluate",
      "Target.detachFromTarget",
    ]);
    await expect.poll(() => browser.activeConnectionCount()).toBe(0);
  } finally {
    await policy.close().catch(() => undefined);
    await browser.close();
  }
});

it.each(["the policy session detaches", "the policy socket closes"] as const)(
  "reports a lost policy connection as soon as %s",
  async (loss) => {
    const { browser, policy } = await startPolicyFixture();
    try {
      await policy.initialize();
      expect(() => policy.assertConnected()).not.toThrow();
      const sessionId = browser.commands.find(
        (command) => command.sessionId !== undefined,
      )?.sessionId;
      if (sessionId === undefined) throw new Error("Expected a policy session");
      if (loss === "the policy session detaches")
        browser.emitEvent({
          method: "Target.detachedFromTarget",
          params: { sessionId, targetId: "allowed-page" },
        });
      else browser.closeActiveConnections();
      const reason =
        loss === "the policy session detaches"
          ? "target_session_detached"
          : "disconnected";
      await expect
        .poll(() => {
          try {
            policy.assertConnected();
            return "connected";
          } catch (cause: unknown) {
            return cause;
          }
        })
        .toMatchObject({ _tag: "BrowserObservationError", reason });
      await expect(policy.assertBlocked()).rejects.toMatchObject({ reason });
    } finally {
      await policy.close().catch(() => undefined);
      await browser.close();
    }
  },
);

it("does not report its own policy session detachment during cleanup as a loss", async () => {
  const { browser, policy } = await startPolicyFixture({
    commandEvents: (command) =>
      command.method === "Target.detachFromTarget"
        ? [
            {
              method: "Target.detachedFromTarget",
              params: {
                sessionId: command.params.sessionId,
                targetId: "allowed-page",
              },
            },
          ]
        : undefined,
    eventsBeforeReply: ["Target.detachFromTarget"],
  });
  try {
    await policy.initialize();
    await policy.close();
    expect(() => policy.assertConnected()).not.toThrow();
    await expect.poll(() => browser.activeConnectionCount()).toBe(0);
  } finally {
    await policy.close().catch(() => undefined);
    await browser.close();
  }
});

it.each(["live", "detached"] as const)(
  "checks whether a frame is still %s when its service-worker query fails",
  async (state) => {
    const { browser, policy, frame } = await startPolicyFixture();
    onTestFinished(() => browser.close());
    try {
      await policy.initialize();
      const failure = new Error("frame evaluation failed");
      frame.evaluate.mockClear().mockImplementationOnce(async () => {
        frame.isDetached.mockReturnValue(state === "detached");
        throw failure;
      });
      if (state === "live")
        await expect(policy.assertBlocked()).rejects.toSatisfy(
          (error: unknown) =>
            error === failure ||
            (error instanceof Error && error.cause === failure),
        );
      else await expect(policy.assertBlocked()).resolves.toBeUndefined();
      expect(frame.evaluate).toHaveBeenCalledOnce();
    } finally {
      await policy.close();
    }
  },
);

it("shares a late navigation stop and retries it without repeating policy cleanup", async () => {
  const { browser, policy, frame } = await startPolicyFixture();
  onTestFinished(() => browser.close());
  try {
    await policy.initialize();
    await policy.close();
    await waitFor(() => expect(browser.activeConnectionCount()).toBe(0));
    const commands = browser.commands.slice();
    const refusal = new Error("main frame declined stop");
    frame.evaluate.mockClear().mockRejectedValueOnce(refusal);
    const results = await Promise.allSettled([
      policy.close(true),
      policy.close(),
    ]);
    expect(results).toEqual([
      { status: "rejected", reason: refusal },
      { status: "rejected", reason: refusal },
    ]);
    await Promise.all([policy.close(), policy.close()]);
    await policy.close(true);
    expect(frame.evaluate.mock.calls).toEqual([
      ["globalThis.stop()"],
      ["globalThis.stop()"],
    ]);
    expect(browser.commands).toEqual(commands);
  } finally {
    await policy.close();
  }
});
