import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PacketCaptureService } from "../../../src/application/captures/PacketCaptureService.js";
import { SignalRecordingService } from "../../../src/application/signals/SignalRecordingService.js";
import { TsharkCaptureProvider } from "../../../src/captures/TsharkCaptureProvider.js";
import { analysisErrorRemediationAction } from "../../../src/domain/analysisErrorPresentation.js";
import { SigrokRecordingProvider } from "../../../src/signals/SigrokRecordingProvider.js";
import { expectResultError } from "../../support/expectResultValue.js";
import { sigrokProducer } from "../../support/process/sigrokProducer.js";
import { tsharkProducer } from "../../support/process/tsharkProducer.js";

const refuseLaunch = async (): Promise<never> => {
  throw new Error("Must not launch");
};
const refuseWorkspace = async (): Promise<never> => {
  throw new Error("Must not allocate");
};

interface RunOptions {
  readonly signal?: AbortSignal;
}

const captures = {
  tool: "TShark",
  operation: "inspect_packet_capture",
  discovery: "inspect_packet_fields",
  observed: {
    packets: [{ "frame.number": ["1"], "ip.addr": ["192.0.2.1", "192.0.2.2"] }],
  },
  discovered: { records: [{ abbreviation: "usb" }] },
  discoveryCalls: 5,
  toolSelection: { selection_source: "environment" },
  workspaceCopy: /decoder-.*[/\\]capture$/u,
  unsupportedHost: {},
  open: async (mode?: string, failCleanup?: boolean) => {
    const f = await tsharkProducer(mode, failCleanup);
    const request = { path: f.path, fields: ["ip.addr"] };
    return {
      ...f,
      run: (options?: RunOptions) => f.service.inspect(request, options),
      discover: (options?: RunOptions) =>
        f.service.inspectFields({ query: "usb" }, options),
      runInvalid: [
        () => f.service.inspect({ ...request, path: "relative.pcap" }),
        () => f.service.inspect({ ...request, interface: "lo0" }),
      ],
    };
  },
  runOnDarwin: () =>
    new PacketCaptureService(
      new TsharkCaptureProvider(
        { REA_TSHARK_COMMAND: process.execPath },
        refuseLaunch,
        refuseWorkspace,
        "darwin",
      ),
    ).inspect({ path: "/recording.pcap", fields: ["ip.addr"] }),
};

const signals = {
  tool: "sigrok-cli",
  operation: "decode_signal_recording",
  discovery: "inspect_signal_decoders",
  observed: { annotations_text: "10-20 uart-1: 42\n" },
  discovered: { decoders: [{ id: "uart" }] },
  discoveryCalls: 4,
  toolSelection: {},
  workspaceCopy: /decoder-.*[/\\]recorded bytes\.vcd$/u,
  unsupportedHost: {
    remediationAction: expect.stringMatching(
      /^(?!.*REA_SIGROK_COMMAND).*Linux/su,
    ),
  },
  open: async (mode?: string, failCleanup?: boolean) => {
    const f = await sigrokProducer(mode, failCleanup);
    const request = { path: f.path, decoders: "uart" };
    return {
      ...f,
      run: (options?: RunOptions) => f.service.decode(request, options),
      discover: (options?: RunOptions) =>
        f.service.inspectDecoders({ query: "uart" }, options),
      runInvalid: [
        () => f.service.decode({ ...request, path: "relative.vcd" }),
        () => f.service.decode({ ...request, driver: "demo" }),
      ],
    };
  },
  runOnDarwin: () =>
    new SignalRecordingService(
      new SigrokRecordingProvider(
        { REA_SIGROK_COMMAND: process.execPath },
        refuseLaunch,
        refuseWorkspace,
        "darwin",
      ),
    ).decode({ path: "/recording.vcd", decoders: "uart" }),
};

describe.each([captures, signals])("$tool recording producer", (producer) => {
  it("refuses new acquisition after provider shutdown", async () => {
    const f = await producer.open();
    await f.service.close();
    expect(await f.run()).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect(f.calls()).toBe(0);
  });

  it("bounds admission without queuing additional snapshots or delaying cancellation", async () => {
    const f = await producer.open("gated");
    const first = f.run();
    await f.acquired;
    const second = f.run();
    const cancelled = f.run({ signal: AbortSignal.abort() });
    f.release();
    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisResourceConstraintError", resource: "capacity" },
    });
    expect(await cancelled).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError" },
    });
    expect(f.calls()).toBe(4);
    expect(await f.run()).toMatchObject({ ok: true });
  });

  it("shares admission with discovery and refuses discovery after shutdown", async () => {
    const f = await producer.open("gated");
    const active = f.run();
    await f.acquired;
    const busy = await f.discover();
    f.release();
    expect(await active).toMatchObject({ ok: true });
    expect(busy).toMatchObject({
      ok: false,
      error: { operation: producer.discovery, resource: "capacity" },
    });
    await f.service.close();
    expect(await f.discover()).toMatchObject({
      ok: false,
      error: { operation: producer.discovery, _tag: "AnalysisCancelledError" },
    });
  });

  it("rejects cancelled and invalid requests before any provider work", async () => {
    const f = await producer.open();
    for (const run of f.runInvalid) expect((await run()).ok).toBe(false);
    const error = expectResultError(
      await f.run({ signal: AbortSignal.abort() }),
    );
    expect(error._tag).toBe("AnalysisCancelledError");
    expect(f.calls()).toBe(0);
  });

  it("refuses unsupported hosts before launching or allocating a workspace", async () => {
    const error = expectResultError(await producer.runOnDarwin());
    expect(error).toMatchObject({
      _tag: "AnalysisCapabilityUnavailableError",
      reason: expect.stringContaining("Linux"),
      ...producer.unsupportedHost,
    });
  });

  it.each([
    ["nonzero", "ProviderAdapterError"],
    ["malformed-copy", "AnalysisArtifactChangedError"],
    ["overflow", "AnalysisResourceConstraintError"],
    ["wait", "AnalysisCancelledError"],
  ])(
    "preserves %s failure and releases the process and snapshot",
    async (mode, tag) => {
      const f = await producer.open(mode);
      const { signal } = f.controller;
      const error = expectResultError(await f.run({ signal }));
      expect(error._tag).toBe(tag);
      if (mode === "wait") expect(error.cause).toBe(signal.reason);
      expect(error.cleanupIncomplete).toBe(false);
      expect(await f.workspaces()).toEqual([]);
    },
  );

  it.each(["run", "discover"] as const)(
    "does not attribute the version probe's output to a %s command that fails to launch",
    async (request) => {
      const f = await producer.open("launch-failure");
      const error = expectResultError(await f[request]());
      expect(f.calls()).toBe(4);
      expect(error).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        resource: "transport",
        reportedLimits: { spawn_error: "E2BIG" },
      });
      expect(error.capturedOutput).toBeUndefined();
    },
  );

  it.each([
    [
      "workspace-full",
      0,
      {
        _tag: "AnalysisResourceConstraintError",
        reportedLimits: { system_code: "ENOSPC" },
      },
    ],
    [
      "snapshot-write-failure",
      3,
      {
        _tag: "ProviderAdapterError",
        diagnostics: { stage: "workspace", system_code: "EEXIST" },
      },
    ],
  ])(
    "reports %s against the private workspace, not the selected input",
    async (mode, calls, failure) => {
      const f = await producer.open(mode);
      expect(expectResultError(await f.run())).toMatchObject(failure);
      expect(f.calls()).toBe(calls);
      expect(await f.workspaces()).toEqual([]);
    },
  );

  it.each(["oversized-copy", "oversized-tool"])(
    "identifies the mutated %s without blaming the admitted source",
    async (mode) => {
      const f = await producer.open(mode);
      expect(expectResultError(await f.run())).toMatchObject({
        _tag: "AnalysisArtifactChangedError",
        path:
          mode === "oversized-tool"
            ? join(f.directory, "producer.mjs")
            : expect.stringMatching(producer.workspaceCopy),
      });
      expect(await f.workspaces()).toEqual([]);
    },
  );

  it("preserves termination signal and effective file ceiling as a resource failure", async () => {
    const f = await producer.open("file-limit");
    const error = expectResultError(await f.run());
    expect(error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      resource: "file-size",
      reportedLimits: { file_bytes: 1048576 },
      capturedOutput: { signal: "SIGXFSZ", stderr: "before file limit\n" },
    });
    expect(analysisErrorRemediationAction(error)).toContain(
      "REA retains the tighter inherited limit",
    );
  });

  it("preserves configured symlink paths separately from resolved tool identities", async () => {
    const f = await producer.open("symlink");
    const identity = {
      configured_path: join(f.directory, "configured-tool"),
      path: join(f.directory, "producer.mjs"),
    };
    expect(await f.run()).toMatchObject({
      ok: true,
      value: {
        normalized_result: {
          tool: { ...identity, ...producer.toolSelection },
          resource_limiter: identity,
        },
      },
    });
  });

  it("preserves complete Evidence when aborted during post-run integrity checks", async () => {
    const f = await producer.open("post-run-abort");
    const error = expectResultError(
      await f.run({ signal: f.controller.signal }),
    );
    expect(error._tag).toBe("AnalysisCancelledError");
    expect(error.partialObservation).toMatchObject({
      normalized_result: {
        ...producer.observed,
        diagnostics: "producer warning\n",
      },
    });
    expect(await f.workspaces()).toEqual([]);
  });

  it("retains completed discovery when cancelled during identity verification", async () => {
    const f = await producer.open("post-run-abort");
    expect(await f.discover({ signal: f.controller.signal })).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisCancelledError",
        partialObservation: {
          operation: producer.discovery,
          normalized_result: producer.discovered,
        },
      },
    });
  });

  it("retains a completed observation and cleanup ownership for retry", async () => {
    const f = await producer.open("ok", true);
    const error = expectResultError(await f.run());
    expect(error.cleanupIncomplete).toBe(true);
    expect(error.partialObservation).toMatchObject({
      operation: producer.operation,
    });
    expect((await f.run()).ok).toBe(false);
    expect(f.calls()).toBe(4);
    f.allowCleanup();
    await f.service.close();
    expect(await f.workspaces()).toEqual([]);
  });

  it("retains completed discovery when cleanup fails and accepts no work until it is retried", async () => {
    const f = await producer.open("ok", true);
    const error = expectResultError(await f.discover());
    expect(error).toMatchObject({
      operation: producer.discovery,
      cleanupIncomplete: true,
      partialObservation: {
        operation: producer.discovery,
        normalized_result: producer.discovered,
      },
    });
    await f.discover();
    await f.run();
    expect(f.calls()).toBe(producer.discoveryCalls);
    for (let attempt = 0; attempt < 2; attempt++)
      await expect(f.service.close()).rejects.toMatchObject({
        operation: producer.discovery,
        cleanupIncomplete: true,
      });
    f.allowCleanup();
    await f.service.close();
    expect(error.cleanupIncomplete).toBe(false);
  });

  it("releases a retained decoder process cleanup before the next run completes", async () => {
    const f = await producer.open("process-cleanup");
    const first = expectResultError(await f.run());
    expect(first.cleanupIncomplete).toBe(true);
    expect(first.cleanupResources).toContainEqual(
      expect.stringMatching(/^process-group:\d+$/),
    );
    const launches = f.calls();
    const blocked = expectResultError(await f.run());
    expect(blocked.cleanupIncomplete).toBe(true);
    expect(f.calls()).toBe(launches);
    f.allowCleanup();
    expect(await f.run()).toMatchObject({ ok: true });
    expect(first.cleanupIncomplete).toBe(false);
    expect(f.calls()).toBeGreaterThan(launches);
  });

  it.each([
    { failsClose: false, request: "run", operation: producer.operation },
    { failsClose: false, request: "discover", operation: producer.discovery },
    { failsClose: true, request: "run", operation: producer.operation },
    { failsClose: true, request: "discover", operation: producer.discovery },
  ] as const)(
    "retains completed Evidence and exact cancellation during workspace close: %j",
    async ({ failsClose, request, operation }) => {
      const f = await producer.open("close-abort", failsClose);
      const { signal } = f.controller;
      const error = expectResultError(await f[request]({ signal }));
      const primary = failsClose ? error.cleanupPrimary : error;
      expect(primary).toMatchObject({ _tag: "AnalysisCancelledError" });
      expect(primary?.cause).toBe(signal.reason);
      expect(error.partialObservation).toMatchObject({ operation });
      expect(error.cleanupIncomplete).toBe(failsClose);
      if (failsClose)
        await expect(f.service.close()).rejects.toMatchObject({
          cleanupIncomplete: true,
        });
      f.allowCleanup();
      await f.service.close();
      expect(error.cleanupIncomplete).toBe(false);
      expect(primary?.cause).toBe(signal.reason);
    },
  );
});
