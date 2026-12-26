import { parseConfig } from "../../../../src/config/parseConfig.js";
import type { BridgeMaxReplyBytes } from "../../../../src/config/bridgeMaxReplyBytes.js";
import type { GhidraCancelGrace } from "../../../../src/config/ghidraCancelGrace.js";
import { GhidraProvider } from "../../../../src/ghidra/GhidraProvider.js";
import { fixtureDosLoadImage } from "../../../../src/ghidra/GhidraLoadImage.fixture.js";
import {
  jsonValueSchema,
  type JsonValue,
} from "../../../../src/domain/jsonValue.js";
import { artifactFilePrimaryFacts } from "../../../../src/resources/ArtifactFileOperation.js";
import {
  AnalysisCancelledError,
  OwnerCancellation,
} from "../../../../src/domain/analysisErrorCore.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { sha256 as digest } from "../../../support/sha256.js";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readFile,
  writeFile,
  open,
  type FileHandle,
} from "node:fs/promises";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import pino from "pino";
import { ConfigurationError } from "../../../../src/domain/configurationErrors.js";
import { withVerifierCleanup } from "../../../../scripts/lib/verifier-cleanup.mjs";
import { awaitAcknowledgement } from "../../../fixtures/lifecycleAcknowledgement.js";
import { phaseArrival, phaseGate } from "../../../support/lifecycleHarness.js";
import type { Logger } from "pino";
import type { ProgressUpdate } from "../../../../src/ports/ProgressReporter.js";

import { err, ok } from "../../../../src/domain/result.js";
import * as GhidraTransport from "../../../../src/ghidra/GhidraTransport.js";
import { GhidraClient } from "../../../../src/ghidra/GhidraClient.js";
import { GhidraWire } from "../../../../src/ghidra/GhidraClientWire.js";
import type { EspAppTarget } from "../../../../src/ghidra/GhidraEspAppProfile.js";
import { GhidraAdmissionError } from "../../../../src/ghidra/GhidraAdmissionError.js";
import { ProviderRunLineage } from "../../../../src/process/ProviderRunLineage.js";
import { PrivateRuntimeRoot } from "../../../../src/process/PrivateRuntimeRoot.js";
import { OwnedFileHandle } from "../../../../src/filesystem/OwnedFileHandle.js";
import { GHIDRA_PROCESS_DIAGNOSTIC_BYTES } from "../../../../src/ghidra/GhidraDiagnostics.js";
import {
  GhidraHeadlessLauncher,
  GhidraLaunchError,
} from "../../../../src/ghidra/GhidraLauncher.js";
import type { GhidraDiagnostic } from "../../../../src/ghidra/GhidraClientTypes.js";
import type {
  GhidraLauncher,
  GhidraLaunchSession,
} from "../../../../src/ghidra/GhidraLauncher.js";
import type { UniversalMachOSlice } from "../../../../src/domain/binaryTargetTypes.js";
import { fat } from "../../../../src/domain/binaryTarget.fixture.js";
import type { ProviderProcessHandle } from "../../../../src/process/ProviderProcess.js";
import type { GhidraTransportKind } from "../../../../src/ghidra/GhidraTransport.js";
import {
  GHIDRA_MUTATING_OPERATIONS,
  GHIDRA_SESSION_CAPABILITIES,
} from "../../../../src/ghidra/GhidraSessionValues.js";
import { waitForExit as waitForChildExit } from "../../../support/process/processFixture.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import {
  GhidraFixtureLauncher as FixtureLauncher,
  ghidraFixturePath as fixturePath,
} from "./ghidraClient.fixture.js";
import { waitFor } from "../../../support/testWait.js";
import { expectRemoved } from "../../../support/expectRemoved.js";

const diagnosticCloseFault = vi.hoisted(() => ({
  path: "",
  failures: 0,
  closed: false,
  pauseOutputOpen: undefined as undefined | (() => Promise<void>),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (String(args[0]).endsWith("stdout.log"))
        await diagnosticCloseFault.pauseOutputOpen?.();
      if (args[0] !== diagnosticCloseFault.path) return handle;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        if (diagnosticCloseFault.failures > 0) {
          diagnosticCloseFault.failures -= 1;
          throw new Error("diagnostic source close failed");
        }
        await close();
        diagnosticCloseFault.closed = true;
      };
      return handle;
    },
  };
});

const PROFILE_DIGEST = "a".repeat(64);
const PROVIDER_VERSION = "12.2";
const TARGET_SHA256 = createHash("sha256")
  .update(readFileSync(fixturePath))
  .digest("hex");
const HOST_TRANSPORT = GhidraTransport.defaultGhidraTransport(process.platform);

const preExitedProcessLauncher = (options: {
  readonly output: string;
  readonly closeOutput: boolean;
  readonly outputDelayMs?: number;
}) => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const process_: ProviderProcessHandle = {
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
    pid: undefined,
    stdout,
    stderr,
    exitCode: 73,
    signalCode: null,
    kill: () => false,
  };
  const finishOutput = () => {
    if (!stdout.writableEnded) stdout.end();
    if (!stderr.writableEnded) stderr.end();
  };
  let endedStreams = 0;
  const maybeClose = () => {
    endedStreams += 1;
    if (endedStreams === 2) emitter.emit("close", 73, null);
  };
  stdout.once("end", maybeClose);
  stderr.once("end", maybeClose);
  const launcher: GhidraLauncher = {
    launch: async (session) => {
      const projectRoot = join(session.runtimeRoot, "project");
      await mkdir(projectRoot, { recursive: true });
      setTimeout(() => {
        if (options.closeOutput) {
          if (!stdout.writableEnded) stdout.end(options.output);
          if (!stderr.writableEnded) stderr.end();
        } else if (!stdout.writableEnded) stdout.write(options.output);
      }, options.outputDelayMs ?? 15);
      return ok({
        process: process_,
        ownsProcessLifetime: true as const,
        projectRoot,
        ghidraLogPath: join(session.runtimeRoot, "ghidra.log"),
        scriptLogPath: join(session.runtimeRoot, "script.log"),
      });
    },
  };
  return { launcher, stdout, stderr, finishOutput };
};

const clients: GhidraClient[] = [];
const UNANSWERED_GRACE: GhidraCancelGrace = { graceMs: 100, source: "setting" };

const clientFor = (
  launcher: GhidraLauncher,
  options: {
    readonly startupTimeoutMs?: number;
    readonly readStartupTimeoutMs?: () => number;
    readonly onDiagnostic?: (event: GhidraDiagnostic) => void;
    readonly transport?: GhidraTransportKind;
    readonly runId?: string;
    readonly logger?: Logger;
    readonly targetPath?: string;
    readonly targetSha256?: string;
    readonly espAppTarget?: EspAppTarget;
    readonly diagnosticsDir?: string;
    readonly universalSlice?: UniversalMachOSlice;
    readonly universalContainerImport?: boolean;
    readonly bridgeMaxReplyBytes?: BridgeMaxReplyBytes;
    readonly cancelGrace?: GhidraCancelGrace;
  } = {},
): GhidraClient => {
  const client = new GhidraClient({
    launcher,
    targetPath: options.targetPath ?? fixturePath,
    targetSha256: options.targetSha256 ?? TARGET_SHA256,
    ...(options.espAppTarget === undefined
      ? {}
      : { espAppTarget: options.espAppTarget }),
    transport: options.transport ?? HOST_TRANSPORT,
    providerVersion: PROVIDER_VERSION,
    profileDigest: PROFILE_DIGEST,
    startupTimeoutMs: options.startupTimeoutMs ?? 10_000,
    ...(options.readStartupTimeoutMs === undefined
      ? {}
      : { readStartupTimeoutMs: options.readStartupTimeoutMs }),
    ...(options.runId === undefined ? {} : { runId: options.runId }),
    ...(options.diagnosticsDir === undefined
      ? {}
      : { diagnosticsDir: options.diagnosticsDir }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.universalSlice === undefined
      ? {}
      : { universalSlice: options.universalSlice }),
    ...(options.universalContainerImport === undefined
      ? {}
      : { universalContainerImport: options.universalContainerImport }),
    ...(options.cancelGrace === undefined
      ? {}
      : { cancelGrace: options.cancelGrace }),
    ...(options.bridgeMaxReplyBytes === undefined
      ? {}
      : { bridgeMaxReplyBytes: options.bridgeMaxReplyBytes }),
    ...(options.onDiagnostic === undefined
      ? {}
      : { onDiagnostic: options.onDiagnostic }),
  });
  clients.push(client);
  return client;
};

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

describe("GhidraClient ready-only dispatch", () => {
  it("does not start cold and preserves the normal result once ready", async () => {
    const launcher = new FixtureLauncher();
    const client = clientFor(launcher);

    await expect(client.callToolIfReady("list_strings", {})).resolves.toBe(
      undefined,
    );
    expect(launcher.processes).toEqual([]);

    const started = await client.start();
    if (!started.ok) throw started.error;
    await expect(client.callToolIfReady("list_strings", {})).resolves.toEqual({
      ok: true,
      value: [expect.objectContaining({ value: "fixture value" })],
    });
    expect(launcher.processes).toHaveLength(1);
  });
});

it.each(["matching", "mismatched", "cancelled"] as const)(
  "gates ESP app requests on the original dump offsets (%s map)",
  async (outcome) => {
    const matching = outcome === "matching";
    const cancellation = new AbortController();
    const runtime = await createTestTempDirectory("rea-esp-startup-");
    const diagnosticsDir = await createTestTempDirectory("rea-esp-logs-");
    const path = join(runtime, "flash.bin");
    const dump = Buffer.alloc(160, 0xff);
    const slotLength = 64;
    const selectedSlot = 16 + slotLength;
    dump.set([1, 2, 3, 4], 48);
    dump.set([5, 6, 7, 8], 60);
    dump.copy(dump, selectedSlot, 16, selectedSlot);
    await writeFile(path, dump);
    const dwarf = join(`${path}.dSYM`, "Contents", "Resources", "DWARF");
    await mkdir(dwarf, { recursive: true });
    await writeFile(join(dwarf, "flash.bin"), "unrelated sidecar");
    const sha256 = digest(dump);
    const ranges = (
      [
        { load_addr: 0x4200_0020, appOffset: 32, classification: "mapped" },
        { load_addr: 0x4038_0000, appOffset: 44, classification: "loaded" },
      ] as const
    ).map(({ load_addr, appOffset, classification }, index) => ({
      kind: "esp-image-segment" as const,
      index,
      load_addr,
      data_len: 4,
      header_offset: appOffset - 8,
      classification,
      app_offset: appOffset,
      dump_offset: selectedSlot + appOffset,
      flash_address: 0x8000 + selectedSlot + appOffset,
      sha256: digest(
        dump.subarray(selectedSlot + appOffset, selectedSlot + appOffset + 4),
      ),
    }));
    const target: EspAppTarget = {
      path,
      sha256,
      kind: "executable",
      format: "esp-app-program",
      architecture: "riscv",
      availableArchitectures: ["riscv"],
      bits: 32,
      byteOrder: "little",
      espFlash: {
        selected: true,
        flashOffset: 0x8000,
        partitionTableOffset: null,
      },
      espApp: {
        manifest_id: `agm_${"a".repeat(64)}`,
        occurrence_id: `occ_${"b".repeat(64)}`,
        root_sha256: sha256,
        logical_path: "partitions/ota_0.bin",
        slot_sha256: digest(
          dump.subarray(selectedSlot, selectedSlot + slotLength),
        ),
        flash_offset: 0x8000,
        table_address: 0x8000,
        slot_offset: selectedSlot,
        slot_length: slotLength,
        partition_size: slotLength,
        image_end: 56,
        layout_limitations: [],
        image_limitations: [],
        chip: { target: "esp32c3", isa: "riscv", source: "header" },
        entry: 0x4038_0000,
        ranges,
      },
    };
    const fixture = new FixtureLauncher();
    const client = clientFor(
      {
        async launch(session) {
          expect(session.targetPath).not.toBe(path);
          expect((await readFile(session.targetPath)).equals(dump)).toBe(true);
          expect(session.targetSha256).toBe(sha256);
          await expectRemoved(`${session.targetPath}.dSYM`);
          return fixture.launch(session);
        },
      },
      {
        targetPath: path,
        targetSha256: sha256,
        espAppTarget: target,
        diagnosticsDir,
      },
    );
    const mapReply = phaseGate<void, JsonValue>();
    const request = GhidraWire.prototype.request;
    const wire = vi
      .spyOn(GhidraWire.prototype, "request")
      .mockImplementation(async function (
        this: GhidraWire,
        method,
        params,
        options,
      ) {
        if (method !== "inspect_native_load_image")
          return request.call(this, method, params, options);
        const observed = await mapReply.hold();
        return options.signal?.aborted === true
          ? request.call(this, method, params, options)
          : ok(observed);
      });
    const operation = client.callTool(
      "list_strings",
      {},
      { signal: cancellation.signal },
    );
    try {
      await mapReply.reached(operation, "ESP app map attestation");
      if (outcome === "cancelled") cancellation.abort();
      expect(client.isReady()).toBe(false);
      await expect(client.callToolIfReady("list_strings", {})).resolves.toBe(
        undefined,
      );
      expect(
        wire.mock.calls.some(([method]) => method === "list_strings"),
      ).toBe(false);
      mapReply.release({
        executable_format: "Raw Binary",
        language_id: "RISCV:LE:32:default",
        compiler_spec_id: "gcc",
        image_base: "0x0",
        default_address_space: "ram",
        source_files: [
          {
            name: "flash.bin",
            size: dump.length,
            original_sha256: sha256,
            modified_sha256: sha256,
          },
        ],
        mappings: ranges
          .toReversed()
          .map(
            ({
              load_addr,
              data_len,
              dump_offset,
              classification,
              sha256: hash,
            }) => ({
              block: `segment_${load_addr.toString(16)}`,
              start: `0x${load_addr.toString(16)}`,
              end: `0x${(load_addr + data_len - 1).toString(16)}`,
              address_space: "ram",
              initialized: true,
              loaded: true,
              overlay: false,
              readable: true,
              writable: classification === "loaded",
              executable: true,
              length: data_len,
              source_file_index: 0,
              file_offset: matching ? dump_offset : dump_offset - slotLength,
              sha256: hash,
            }),
          ),
        relocations: [],
        entry_points: ["0x40380000"],
        entry_context: [{ address: "0x40380000", registers: [] }],
      });
      const result = await operation;
      expect(
        wire.mock.calls.filter(
          ([method]) => method === "inspect_native_load_image",
        ),
      ).toHaveLength(1);
      if (matching) {
        expect(result).toMatchObject({ ok: true });
        expect(client.isReady()).toBe(true);
        await client.close();
      } else if (outcome === "cancelled") {
        expect(result).toMatchObject({
          ok: false,
          error: { kind: "cancelled", message: "Ghidra startup was cancelled" },
        });
        expect(client.isReady()).toBe(false);
      } else {
        expect(result).toMatchObject({
          ok: false,
          error: {
            kind: "admission",
            cause: {
              diagnostics: {
                reason: "esp_app_map_mismatch",
                target_selection: {
                  occurrence_id: target.espApp.occurrence_id,
                },
              },
            },
          },
        });
        if (result.ok) throw new Error("Expected the ESP map to be refused");
        const logs = result.error.diagnostics.diagnostics_export_path;
        if (typeof logs !== "string")
          throw new Error("Missing diagnostic export path");
        await expect(
          readFile(join(logs, "manifest.json"), "utf8"),
        ).resolves.toContain(sha256);
        expect(
          wire.mock.calls.some(([method]) => method === "list_strings"),
        ).toBe(false);
        expect(client.isReady()).toBe(false);
      }
      await expectRemoved(fixture.runtimeRoots[0]);
      expect((await readFile(path)).equals(dump)).toBe(true);
    } finally {
      mapReply.release(null);
      try {
        await operation;
      } finally {
        await client.close();
        wire.mockRestore();
      }
    }
  },
);

it("reports unknown startup work and stops notifications when cancellation releases the process", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const launcher = new FixtureLauncher("silent");
  const client = clientFor(launcher, { startupTimeoutMs: 30_000 });
  const controller = new AbortController();
  const updates: ProgressUpdate[] = [];
  const started = client.start(controller.signal, {
    report: async (update) => {
      updates.push(update);
      controller.abort();
    },
  });
  const child = await launcher.started;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await started).toMatchObject({
    ok: false,
    error: { kind: "cancelled" },
  });
  expect(updates).toEqual([
    expect.objectContaining({
      phase: "ghidra_startup",
      completed: 0,
      total: null,
      message: expect.stringContaining("Waiting for Ghidra startup"),
    }),
  ]);
  await client.close();
  await expect(waitForChildExit(child, 5_000)).resolves.toBe(true);
  await expectRemoved(launcher.runtimeRoots[0]);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(updates).toHaveLength(1);
});

it("keeps one shared startup despite a failed progress sink and stops reports after readiness", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const launcher = new FixtureLauncher();
  const sharedStartup = phaseGate();
  const client = clientFor(
    {
      async launch(session) {
        await sharedStartup.hold();
        return launcher.launch(session);
      },
    },
    { startupTimeoutMs: 30_000 },
  );
  let reports = 0;
  const started = client.start(undefined, {
    report: async () => {
      reports += 1;
      throw new Error("notification unavailable");
    },
  });
  const concurrent = client.start();
  await sharedStartup.reached(started, "shared Ghidra launch");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(reports).toBe(1);
  sharedStartup.release();
  await expect(started).resolves.toMatchObject({ ok: true });
  await expect(concurrent).resolves.toMatchObject({ ok: true });
  expect(launcher.processes).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(reports).toBe(1);
});

it.each(["descriptor-close", "result-consumption"] as const)(
  "preserves DOS cancellation at the actual snapshot %s boundary",
  async (phase) => {
    const fixture = fixtureDosLoadImage();
    const directory = await createTestTempDirectory("rea-dos-cancel-");
    const targetPath = join(directory, "fixture.exe");
    await writeFile(targetPath, fixture.bytes);
    const live = clientFor(new FixtureLauncher(), {
      targetPath,
      targetSha256: fixture.sha256,
    });
    const started = await live.start();
    if (!started.ok) throw started.error;
    const caller = new AbortController();
    const reason = { caller: phase };
    const config = parseConfig({
      GHIDRA_INSTALL_DIR: "/controlled/ghidra_12.2_PUBLIC",
    });
    if (!config.ok) throw config.error;
    const provider = new GhidraProvider(
      config.value,
      pino({ level: "silent" }),
      {},
      {
        platform: "linux",
        architecture: "x64",
        readText: () => "application.version=12.2\napplication.java.min=25\n",
        executable: () => true,
        probeJava: () =>
          ok({
            osArch: "amd64",
            osName: "Linux",
            version: "25.0.1",
            major: 25,
            home: "/controlled/jdk-25",
            bits: 64,
            runtime: "jdk",
          }),
      },
      () => ({
        start: () => live.start(),
        callTool: async () => ok(jsonValueSchema.parse(fixture.observation)),
        attestDosTargetSnapshot: async (observations, signal) => {
          const result = await live.attestDosTargetSnapshot(
            observations,
            signal,
          );
          if (phase === "result-consumption" && result.ok) caller.abort(reason);
          return result;
        },
        close: () => live.close(),
      }),
    );
    const target = {
      path: targetPath,
      sha256: fixture.sha256,
      kind: "executable" as const,
      format: "dos-mz" as const,
      architecture: "x86" as const,
      availableArchitectures: ["x86" as const],
    };
    const profile = await provider.resolveAnalysisProfile(target);
    if (!profile.ok || profile.value.profile === null)
      throw new Error("Expected DOS profile");
    const client = provider.createClient(target, profile.value.profile);
    let closedOwner: OwnedFileHandle | undefined;
    const original = OwnedFileHandle.prototype.close;
    const close =
      phase === "descriptor-close"
        ? vi
            .spyOn(OwnedFileHandle.prototype, "close")
            .mockImplementationOnce(async function (this: OwnedFileHandle) {
              closedOwner = this;
              await original.call(this);
              caller.abort(reason);
            })
        : undefined;
    onTestFinished(async () => {
      close?.mockRestore();
      await client.close();
    });
    const result = await client.execute(
      "inspect_native_load_image",
      {},
      { signal: caller.signal },
    );
    if (result.ok) throw new Error("Expected DOS cancellation");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.cause).toBe(reason);
    if (phase === "descriptor-close") {
      expect(closedOwner?.handle.fd).toBe(-1);
      expect(result.error.partialObservation).toMatchObject({
        kind: "native-load-image",
        stage: "completed",
        result: { status: "verified", observations: fixture.observation },
      });
      expect(result.error.diagnostics).toMatchObject({
        load_image_observations: fixture.observation,
      });
    } else {
      expect(result.error.partialObservation).toMatchObject({
        kind: "native-load-image",
        stage: "completed",
        result: { status: "verified", observations: fixture.observation },
      });
    }
    close?.mockRestore();
    expect((await client.close()).ok).toBe(true);
  },
);

it.each([false, true])(
  "retains a completed bounded MZ comparison through failed close (cancel=%s)",
  async (cancel) => {
    const fixture = fixtureDosLoadImage();
    const directory = await createTestTempDirectory("rea-mz-finalization-");
    const targetPath = join(directory, "inert.exe");
    await writeFile(targetPath, fixture.bytes);
    const client = clientFor(new FixtureLauncher(), {
      targetPath,
      targetSha256: fixture.sha256,
    });
    const started = await client.start();
    if (!started.ok) throw started.error;
    const caller = new AbortController();
    const reason = { stage: "MZ descriptor close" };
    let allowClose = false;
    const original = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(function (this: OwnedFileHandle) {
        if (allowClose) return original.call(this);
        if (cancel) caller.abort(reason);
        return Promise.reject(
          new Error("controlled MZ descriptor close failure"),
        );
      });
    onTestFinished(async () => {
      allowClose = true;
      await client.close();
      close.mockRestore();
    });
    const result = await client.attestDosTargetSnapshot(
      fixture.observation,
      caller.signal,
    );
    if (result.ok) throw new Error("Expected finalization failure");
    expect(result.error.kind).toBe(cancel ? "cancelled" : "protocol");
    if (cancel) expect(result.error.cancellation?.reason).toBe(reason);
    expect(result.error.partialObservation).toMatchObject({
      kind: "native-load-image",
      stage: "completed",
      result: { status: "verified", observations: fixture.observation },
    });
    expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(true);
    const blocked = await client.attestDosTargetSnapshot(fixture.observation);
    expect(blocked.ok).toBe(false);
    expect(new Set(close.mock.contexts).size).toBe(1);
    allowClose = true;
    expect((await client.close()).ok).toBe(true);
    expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
    expect(result.error.cleanupFailure?.cleanupResources).toEqual([]);
  },
);

it.each([false, true])(
  "preserves an explicit MZ refusal through finalization (failed close=%s)",
  async (failClose) => {
    const fixture = fixtureDosLoadImage();
    fixture.bytes[0] = 0;
    const directory = await createTestTempDirectory("rea-mz-refusal-");
    const targetPath = join(directory, "inert.exe");
    await writeFile(targetPath, fixture.bytes);
    const client = clientFor(new FixtureLauncher(), {
      targetPath,
      targetSha256: createHash("sha256").update(fixture.bytes).digest("hex"),
    });
    const started = await client.start();
    if (!started.ok) throw started.error;
    const close = failClose
      ? vi
          .spyOn(OwnedFileHandle.prototype, "close")
          .mockRejectedValueOnce(new Error("controlled refusal close failure"))
      : undefined;
    onTestFinished(async () => {
      close?.mockRestore();
      await client.close();
    });
    const result = await client.attestDosTargetSnapshot(fixture.observation);
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "protocol",
        message: "invalid or truncated DOS MZ header",
        diagnostics: { failure_message: "invalid or truncated DOS MZ header" },
      },
    });
    if (result.ok) throw new Error("Expected MZ refusal");
    expect(result.error.cleanupFailure?.cleanupIncomplete ?? false).toBe(
      failClose,
    );
  },
);

it("hashes snapshot section ranges in the same pass as the whole-file digest", async () => {
  const client = clientFor(new FixtureLauncher());
  const started = await client.start();
  if (!started.ok) throw started.error;
  onTestFinished(async () => {
    await client.close();
  });
  const bytes = readFileSync(fixturePath);
  const result = await client.hashTargetSnapshotRanges([
    { start: 0, end: 4 },
    { start: 4, end: bytes.length },
    { start: 2, end: 2 },
  ]);
  expect(result).toEqual({
    ok: true,
    value: {
      sha256: digest(bytes),
      bytes: bytes.length,
      rangeSha256: [
        digest(bytes.subarray(0, 4)),
        digest(bytes.subarray(4)),
        digest(Buffer.alloc(0)),
      ],
    },
  });
});

it("reads bounded positional ranges of the snapshot without capturing the file", async () => {
  const client = clientFor(new FixtureLauncher());
  const started = await client.start();
  if (!started.ok) throw started.error;
  onTestFinished(async () => {
    await client.close();
  });
  const bytes = readFileSync(fixturePath);
  const result = await client.readTargetSnapshotRanges(async (range, size) => ({
    size,
    head: Buffer.from(await range(0, 4)),
    middle: Buffer.from(await range(2, 3)),
    pastEnd: Buffer.from(await range(bytes.length - 2, 16)),
  }));
  expect(result).toEqual({
    ok: true,
    value: {
      size: bytes.length,
      head: bytes.subarray(0, 4),
      middle: bytes.subarray(2, 5),
      pastEnd: bytes.subarray(bytes.length - 2),
    },
  });
});

it("reports snapshot descriptor cleanup immediately and resolves its exact error on retry", async () => {
  const client = clientFor(new FixtureLauncher());
  const started = await client.start();
  if (!started.ok) throw started.error;
  let allowClose = false;
  const original = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(function (this: OwnedFileHandle) {
      return allowClose
        ? original.call(this)
        : Promise.reject(new Error("controlled snapshot close failure"));
    });
  onTestFinished(async () => {
    allowClose = true;
    close.mockRestore();
    await client.close();
  });
  const result = await client.hashTargetSnapshot();
  if (result.ok) throw new Error("Expected snapshot final close failure");
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(true);
  expect(result.error.partialObservation).toMatchObject({
    sha256: TARGET_SHA256,
    bytes: readFileSync(fixturePath).length,
  });
  const blocked = await client.hashTargetSnapshot();
  expect(blocked.ok).toBe(false);
  if (blocked.ok)
    throw new Error("Expected cleanup to block snapshot admission");
  expect(blocked.error.cleanupFailure?.cleanupIncomplete).toBe(true);
  expect(new Set(close.mock.contexts).size).toBe(1);
  const retry = await client.close();
  expect(retry.ok).toBe(false);
  allowClose = true;
  expect((await client.close()).ok).toBe(true);
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
  expect(result.error.cleanupFailure?.cleanupResources).toEqual([]);
  expect(blocked.error.cleanupFailure?.cleanupIncomplete).toBe(false);
  if (!retry.ok) expect(retry.error.cleanupIncomplete).toBe(false);
});

it("preserves completed snapshot hashing and exact cancellation during descriptor close", async () => {
  const client = clientFor(new FixtureLauncher());
  const started = await client.start();
  if (!started.ok) throw started.error;
  const controller = new AbortController();
  const reason = { phase: "snapshot-final-close" };
  const original = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedFileHandle) {
      await original.call(this);
      controller.abort(reason);
    });
  onTestFinished(() => close.mockRestore());
  const result = await client.hashTargetSnapshot(controller.signal);
  if (result.ok) throw new Error("Expected final-close cancellation");
  expect(result.error.kind).toBe("cancelled");
  expect(result.error.cancellation?.reason).toBe(reason);
  expect(result.error).toMatchObject({
    partialObservation: {
      sha256: TARGET_SHA256,
      bytes: readFileSync(fixturePath).length,
    },
  });
});

it.each([undefined, 0])(
  "retains completed snapshot capture facts through failed close (limit=%s)",
  async (limit) => {
    const client = clientFor(new FixtureLauncher());
    const started = await client.start();
    if (!started.ok) throw started.error;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockRejectedValueOnce(new Error("controlled capture close failure"));
    onTestFinished(async () => {
      close.mockRestore();
      await client.close();
    });
    const result = await client.readTargetSnapshot(limit);
    if (result.ok) throw new Error("Expected capture cleanup failure");
    expect(result.error.partialObservation).toEqual({
      kind: "file-snapshot-read",
      path: expect.any(String),
      admitted_sha256: TARGET_SHA256,
      capture:
        limit === undefined
          ? { status: "captured", bytes: readFileSync(fixturePath).length }
          : {
              status: "over-capacity",
              source_bytes_at_least: readFileSync(fixturePath).length,
              maximum_bytes: limit,
            },
    });
    expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(true);
    expect((await client.close()).ok).toBe(true);
    expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
  },
);

it("joins a snapshot read before closing its descriptor and runtime", async () => {
  const launcher = new FixtureLauncher();
  const client = clientFor(launcher);
  const started = await client.start();
  if (!started.ok) throw started.error;
  const child = launcher.processes[0];
  if (child === undefined) throw new Error("Missing bounded fixture child");
  const childClosed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  const probe = await open(fixturePath, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const snapshotRead = phaseGate();
  let captured: FileHandle | undefined;
  const original = prototype.read;
  const read = vi
    .spyOn(prototype, "read")
    .mockImplementationOnce(async function (
      this: FileHandle,
      ...args: Parameters<FileHandle["read"]>
    ) {
      captured = this;
      await snapshotRead.hold();
      return Reflect.apply(original, this, args);
    });
  let pending: ReturnType<GhidraClient["hashTargetSnapshot"]> | undefined;
  onTestFinished(async () => {
    snapshotRead.release();
    await pending;
    read.mockRestore();
    await client.close();
  });
  pending = client.hashTargetSnapshot();
  await snapshotRead.reached(pending, "target snapshot read");
  const closing = client.close();
  await childClosed;
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(captured?.fd).toBeGreaterThanOrEqual(0);
  const root = launcher.runtimeRoots[0];
  if (root === undefined) throw new Error("Missing runtime root");
  await expect(access(root)).resolves.toBeUndefined();
  snapshotRead.release();
  expect((await pending).ok).toBe(true);
  expect((await closing).ok).toBe(true);
  expect(captured?.fd).toBe(-1);
  await expect(access(root)).rejects.toMatchObject({ code: "ENOENT" });
});

it("preserves snapshot cancellation and completed hash while final close also fails", async () => {
  const client = clientFor(new FixtureLauncher());
  const started = await client.start();
  if (!started.ok) throw started.error;
  const controller = new AbortController();
  const reason = { phase: "snapshot-cancel-and-failed-close" };
  let allowClose = false;
  const original = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(function (this: OwnedFileHandle) {
      if (allowClose) return original.call(this);
      controller.abort(reason);
      return Promise.reject(new Error("controlled cancellation close failure"));
    });
  onTestFinished(async () => {
    allowClose = true;
    await client.close();
    close.mockRestore();
  });
  const result = await client.hashTargetSnapshot(controller.signal);
  if (result.ok) throw new Error("Expected cancellation and cleanup failure");
  expect(result.error.kind).toBe("cancelled");
  expect(result.error.cancellation?.reason).toBe(reason);
  expect(result.error.partialObservation).toMatchObject({
    sha256: TARGET_SHA256,
    bytes: readFileSync(fixturePath).length,
  });
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(true);
  allowClose = true;
  expect((await client.close()).ok).toBe(true);
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
});

it.each(
  (["hash", "capture"] as const).flatMap((operation) =>
    [null, "caller stopped", new Error("caller stopped")].flatMap((reason) =>
      [false, true].map((failClose) => ({ operation, reason, failClose })),
    ),
  ),
)(
  "preserves active snapshot cancellation: $operation, $reason, failed close=$failClose",
  async ({ operation, reason, failClose }) => {
    const client = clientFor(new FixtureLauncher());
    const started = await client.start();
    if (!started.ok) throw started.error;
    const controller = new AbortController();
    const probe = await open(fixturePath, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const originalRead = prototype.read;
    const read = vi
      .spyOn(prototype, "read")
      .mockImplementationOnce(async function (
        this: FileHandle,
        ...args: Parameters<FileHandle["read"]>
      ) {
        const result = await Reflect.apply(originalRead, this, [
          args[0],
          0,
          1,
          null,
        ]);
        controller.abort(reason);
        return result;
      });
    let allowClose = !failClose;
    const originalClose = OwnedFileHandle.prototype.close;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockImplementation(function (this: OwnedFileHandle) {
        return allowClose
          ? originalClose.call(this)
          : Promise.reject(new Error("controlled active-read close failure"));
      });
    onTestFinished(async () => {
      allowClose = true;
      read.mockRestore();
      await client.close();
      close.mockRestore();
    });
    const result =
      operation === "hash"
        ? await client.hashTargetSnapshot(controller.signal)
        : await client.readTargetSnapshot(undefined, controller.signal);
    if (result.ok) throw new Error("Expected active read cancellation");
    expect(result.error.kind).toBe("cancelled");
    expect(result.error.cancellation?.reason).toBe(reason);
    expect(result.error.partialObservation).toBeUndefined();
    expect(result.error.cleanupFailure?.cleanupIncomplete ?? false).toBe(
      failClose,
    );
    allowClose = true;
    expect((await client.close()).ok).toBe(true);
    expect(result.error.cleanupFailure?.cleanupIncomplete ?? false).toBe(false);
  },
);

it("keeps a snapshot read failure primary across late cancellation and failed close", async () => {
  const client = clientFor(new FixtureLauncher());
  const started = await client.start();
  if (!started.ok) throw started.error;
  const controller = new AbortController();
  const physical = new Error("controlled snapshot physical read failure");
  const probe = await open(fixturePath, "r");
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  const read = vi.spyOn(prototype, "read").mockRejectedValueOnce(physical);
  let allowClose = false;
  const original = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(function (this: OwnedFileHandle) {
      if (allowClose) return original.call(this);
      controller.abort({ phase: "late-snapshot-close" });
      return Promise.reject(
        new Error("controlled close failure after read failure"),
      );
    });
  onTestFinished(async () => {
    allowClose = true;
    read.mockRestore();
    await client.close();
    close.mockRestore();
  });
  const result = await client.hashTargetSnapshot(controller.signal);
  if (result.ok) throw new Error("Expected read and cleanup failure");
  expect(result.error.kind).toBe("protocol");
  expect(result.error.cancellation).toBeUndefined();
  expect(artifactFilePrimaryFacts(result.error.cause)).toEqual({
    cause: physical,
    origin: "owned-or-classified",
  });
  expect(result.error.partialObservation).toBeUndefined();
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(true);
  allowClose = true;
  expect((await client.close()).ok).toBe(true);
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
});

it("keeps runtime cleanup pending after a snapshot descriptor releases and shrinks live resources", async () => {
  const launcher = new FixtureLauncher();
  const client = clientFor(launcher);
  const started = await client.start();
  if (!started.ok) throw started.error;
  let allowClose = false;
  const original = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(function (this: OwnedFileHandle) {
      return allowClose
        ? original.call(this)
        : Promise.reject(new Error("controlled snapshot close failure"));
    });
  let restoreRoot: (() => void) | undefined;
  onTestFinished(async () => {
    allowClose = true;
    close.mockRestore();
    restoreRoot?.();
    await client.close();
  });
  const result = await client.hashTargetSnapshot();
  if (result.ok) throw new Error("Expected file cleanup failure");
  const first = await client.close();
  if (first.ok) throw new Error("Expected pending descriptor cleanup");
  allowClose = true;
  const rootClose = vi
    .spyOn(PrivateRuntimeRoot.prototype, "close")
    .mockRejectedValueOnce(new Error("controlled root removal failure"));
  restoreRoot = () => rootClose.mockRestore();
  const second = await client.close();
  if (second.ok) throw new Error("Expected pending root cleanup");
  expect(result.error.cleanupFailure?.cleanupIncomplete).toBe(false);
  expect(result.error.cleanupFailure?.cleanupResources).toEqual([]);
  expect(first.error.cleanupIncomplete).toBe(true);
  expect(first.error.cleanupResources).toEqual([launcher.runtimeRoots[0]]);
  expect(second.error.cleanupResources).toEqual([launcher.runtimeRoots[0]]);
  expect((await client.close()).ok).toBe(true);
  expect(first.error.cleanupIncomplete).toBe(false);
  expect(second.error.cleanupIncomplete).toBe(false);
});

describe("GhidraClient captured source snapshot", () => {
  it("retains a snapshot descriptor whose close failed until session cleanup succeeds", async () => {
    const client = clientFor(new FixtureLauncher());
    const started = await client.start();
    if (!started.ok) throw started.error;
    const close = vi
      .spyOn(OwnedFileHandle.prototype, "close")
      .mockRejectedValueOnce(new Error("snapshot descriptor close failed"))
      .mockRejectedValueOnce(new Error("snapshot descriptor close failed"));
    try {
      await expect(client.hashTargetSnapshot()).resolves.toMatchObject({
        ok: false,
        error: { kind: "protocol" },
      });
      const owner = close.mock.contexts[0];
      expect(owner).toBeInstanceOf(OwnedFileHandle);
      await expect(client.close()).resolves.toMatchObject({
        ok: false,
        error: { cleanupIncomplete: true },
      });
      expect(client.operationHealthSnapshot()).toMatchObject({
        state: "unknown",
      });
      const closed = await client.close();
      if (!closed.ok) throw closed.error;
      expect(client.operationHealthSnapshot()).toBeUndefined();
      expect(
        close.mock.contexts.filter((context) => context === owner),
      ).toHaveLength(3);
    } finally {
      close.mockRestore();
    }
  });

  it("hashes complete private snapshots with bounded chunks and abortable reads", async () => {
    const root = await createTestTempDirectory("rea-ghidra-hash-");
    const source = join(root, "firmware.bin");
    const bytes = Buffer.alloc(512 * 1024 + 3, 0xa5);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await writeFile(source, bytes);
    const client = clientFor(new FixtureLauncher(), {
      targetPath: source,
      targetSha256: sha256,
    });
    await expect(client.hashTargetSnapshot()).resolves.toMatchObject({
      ok: false,
      error: { kind: "protocol" },
    });
    const started = await client.start();
    if (!started.ok) throw started.error;
    await writeFile(source, "changed original");
    const allocate = Buffer.allocUnsafe;
    const allocations = vi.spyOn(Buffer, "allocUnsafe");
    try {
      const identity = await client.hashTargetSnapshot();
      if (!identity.ok) throw identity.error;
      expect(identity.value).toEqual({ sha256, bytes: bytes.length });
      expect(allocations.mock.calls.length).toBeGreaterThan(1);
      expect(
        Math.max(...allocations.mock.calls.map(([size]) => size)),
      ).toBeLessThan(bytes.length);
      const controller = new AbortController();
      allocations.mockImplementationOnce((size) => {
        controller.abort();
        return allocate(size);
      });
      await expect(
        client.hashTargetSnapshot(controller.signal),
      ).resolves.toMatchObject({ ok: false, error: { kind: "cancelled" } });
    } finally {
      allocations.mockRestore();
    }
    await expect(client.hashTargetSnapshot()).resolves.toMatchObject({
      ok: true,
      value: { sha256, bytes: bytes.length },
    });
    await client.close();
    await expect(client.hashTargetSnapshot()).resolves.toMatchObject({
      ok: false,
      error: { kind: "protocol" },
    });
  });

  it("exposes the immutable import snapshot only during the live session", async () => {
    const client = clientFor(new FixtureLauncher());
    await expect(client.readTargetSnapshot()).resolves.toMatchObject({
      ok: false,
      error: { kind: "protocol" },
    });
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    const abortedRead = new AbortController();
    abortedRead.abort();
    await expect(
      client.readTargetSnapshot(1024, abortedRead.signal),
    ).resolves.toMatchObject({ ok: false, error: { kind: "cancelled" } });
    const snapshot = await client.readTargetSnapshot();
    expect(snapshot.ok).toBe(true);
    const expected = readFileSync(fixturePath);
    if (snapshot.ok)
      expect(snapshot.value).toEqual({
        kind: "captured",
        bytes: expected,
      });
    await expect(
      client.readTargetSnapshot(expected.length),
    ).resolves.toMatchObject({
      ok: true,
      value: { kind: "captured", bytes: expected },
    });
    const bounded = await client.readTargetSnapshot(0);
    expect(bounded).toMatchObject({
      ok: true,
      value: {
        kind: "over-capacity",
        maximumBytes: 0,
        sourceBytesAtLeast: readFileSync(fixturePath).length,
      },
    });
    await client.close();
    await expect(client.readTargetSnapshot()).resolves.toMatchObject({
      ok: false,
      error: { kind: "protocol" },
    });
  });
});

it("scopes authenticated input-failure diagnostics to the request while retaining session output", async () => {
  const client = clientFor(new FixtureLauncher("remote_error"));

  const result = await client.callTool("list_procedures", {
    document: null,
    offset: 0,
    limit: 500,
  });

  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: "remote",
      remoteCode: "not_found",
      diagnostics: {
        diagnostic_scope: "request",
        remote_code: "not_found",
        remote_message: "Unknown Ghidra procedure name",
        failure_output: {
          stdout: { text: "Fixture request rejected: missing procedure\n" },
          complete: true,
        },
      },
    },
  });
  if (result.ok) throw new Error("Expected remote lookup failure");
  expect(result.error.diagnostics).not.toHaveProperty("stdout");
  expect(result.error.diagnostics).not.toHaveProperty("stderr");
  expect(result.error.diagnostics).not.toHaveProperty("launch_support");
  expect(client.diagnostics()).toMatchObject({
    stdout: {
      text: "Fixture launcher startup output\nFixture request rejected: missing procedure\n",
    },
  });
  expect(client.isReady()).toBe(true);
  await expect(
    client.callTool("list_strings", { document: null }),
  ).resolves.toMatchObject({ ok: true });
  await client.close();
  expect(client.diagnostics()).toMatchObject({
    stdout: {
      text: expect.stringContaining("Fixture launcher startup output"),
    },
  });
});

it("retains launcher diagnostics when an input error rejects the startup handshake", async () => {
  const client = clientFor(new FixtureLauncher("remote_startup_error"));
  const result = await client.start();
  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: "remote",
      remoteCode: "invalid_request",
      diagnostics: {
        stdout: {
          text: expect.stringContaining("Fixture launcher startup output"),
        },
      },
    },
  });
  if (result.ok) throw new Error("Expected startup failure");
  expect(result.error.diagnostics).not.toHaveProperty("diagnostic_scope");
});

it.each(
  (
    ["import_identity_unavailable", "import_identity_mismatch"] as const
  ).flatMap((code) =>
    (HOST_TRANSPORT === "unix-socket"
      ? ([HOST_TRANSPORT, "authenticated-loopback-tcp"] as const)
      : ([HOST_TRANSPORT] as const)
    ).map((transport) => [code, transport] as const),
  ),
)(
  "retains structured %s from %s startup and cleans the failed bridge",
  async (code, transport) => {
    const launcher = new FixtureLauncher(code);
    const client = clientFor(launcher, { transport });
    const result = await client.start();
    if (result.ok) throw new Error("Expected identity admission failure");
    expect(result.error.kind).toBe("admission");
    expect(result.error.cause).toBeInstanceOf(GhidraAdmissionError);
    expect(result.error.cause).toMatchObject({ code });
    expect(client.isReady()).toBe(false);
    await expect(waitForExit(launcher.processes[0])).resolves.toBe(true);
    expect(launcher.requests).toEqual(["ping", "shutdown"]);
    await expectRemoved(launcher.runtimeRoots[0]);
  },
);

it("does not classify a later remote error as an identity admission failure", async () => {
  const client = clientFor(new FixtureLauncher("late_identity_failure"));
  expect((await client.start()).ok).toBe(true);
  const result = await client.callTool("list_strings", {});
  if (result.ok) throw new Error("Expected the fixture's later remote failure");
  expect(result.error.kind).toBe("remote");
  expect(result.error.remoteCode).toBe("import_identity_mismatch");
  expect(result.error.cause).not.toBeInstanceOf(GhidraAdmissionError);
  expect(client.isReady()).toBe(true);
});

describe("GhidraClient universal Mach-O slice", () => {
  it.skipIf(process.platform === "win32").each([false, true])(
    "completes the handshake under the digest Ghidra records (container import: %s)",
    async (universalContainerImport) => {
      const bytes = fat([0x01000007, 0x0100000c]);
      const universalSlice = { offset: 80, size: 32 };
      const directory = await createTestTempDirectory("rea-ghidra-slice-");
      const targetPath = join(directory, "universal");
      await writeFile(targetPath, bytes);
      const sessions: GhidraLaunchSession[] = [];
      const fixture = new FixtureLauncher();
      const client = clientFor(
        {
          launch: (session) => {
            sessions.push(session);
            return fixture.launch(session);
          },
        },
        {
          targetPath,
          targetSha256: createHash("sha256").update(bytes).digest("hex"),
          universalSlice,
          universalContainerImport,
        },
      );
      const container = createHash("sha256").update(bytes).digest("hex");
      const slice = createHash("sha256")
        .update(bytes.subarray(80, 112))
        .digest("hex");
      expect(await client.start()).toMatchObject({ ok: true });
      expect(sessions).toMatchObject([
        {
          targetSha256: universalContainerImport ? container : slice,
          ...(universalContainerImport ? { targetSourceSha256: slice } : {}),
          targetFileOffsetBase: 80,
        },
      ]);
    },
  );
});

describe("GhidraClient", () => {
  it("completes an exact, fragmented post-analysis handshake", async () => {
    const launcher = new FixtureLauncher("fragmented");
    const client = clientFor(launcher);

    const started = await client.start();
    const expectedCapabilities = GHIDRA_SESSION_CAPABILITIES.filter(
      (value) =>
        HOST_TRANSPORT === "unix-socket" ||
        !GHIDRA_MUTATING_OPERATIONS.has(value),
    );
    expect(started).toMatchObject({
      ok: true,
      value: {
        provider: { id: "ghidra", version: PROVIDER_VERSION },
        profile_digest: PROFILE_DIGEST,
        read_only: HOST_TRANSPORT !== "unix-socket",
        analysis_complete: true,
        analysis_timed_out: false,
        target: {
          image_base: "0x1000",
          default_address_space: "ram",
        },
      },
    });
    if (started.ok) {
      expect(new Set(started.value.capabilities)).toEqual(
        new Set(expectedCapabilities),
      );
      expect(started.value.capabilities).toHaveLength(
        expectedCapabilities.length,
      );
      expect(started.value).not.toHaveProperty("bridge_version");
    }
    if (HOST_TRANSPORT === "unix-socket")
      expect(Buffer.byteLength(launcher.endpointPaths[0] ?? "")).toBeLessThan(
        108,
      );
    else expect(launcher.endpointPaths[0]).toMatch(/bridge-endpoint\.json$/u);

    await expect(
      client.callTool("list_strings", { document: null }),
    ).resolves.toMatchObject({
      ok: true,
      value: [{ address: "0x2000", value: "fixture �雪🦊" }],
    });
  });

  it.each(["valid_then_invalid", "valid_then_invalid_split"] as const)(
    "retains a complete reply before later malformed bytes (%s)",
    async (mode) => {
      const client = clientFor(new FixtureLauncher(mode));
      expect((await client.start()).ok).toBe(true);
      const completed = client.callTool("list_strings", { document: null });
      const later = client.callTool("list_procedures", { document: null });
      await expect(completed).resolves.toEqual({
        ok: true,
        value: "completed",
      });
      await expect(later).resolves.toMatchObject({
        ok: false,
        error: { kind: "protocol" },
      });
    },
  );

  it("keeps a valid UTF-8 EOF without a newline distinct from malformed bytes", async () => {
    const client = clientFor(new FixtureLauncher("valid_utf8_end"));
    await expect(
      client.callTool("list_strings", { document: null }),
    ).resolves.toMatchObject({
      ok: false,
      error: { kind: "process" },
    });
  });

  it.each(["invalid_utf8", "invalid_utf8_split", "invalid_utf8_end"] as const)(
    "rejects malformed response bytes (%s) instead of replacement-decoding string evidence",
    async (mode) => {
      const client = clientFor(new FixtureLauncher(mode));
      await expect(
        client.callTool("list_strings", { document: null }),
      ).resolves.toMatchObject({
        ok: false,
        error: {
          kind: "protocol",
          message: "Ghidra bridge response is not valid UTF-8",
        },
      });
    },
  );

  it("accepts an owned-socket result above 64 MiB", async () => {
    const client = clientFor(new FixtureLauncher("oversized_result"));
    const result = await client.callTool("list_strings", { document: null });

    if (!result.ok) throw result.error;
    if (!Array.isArray(result.value))
      throw new TypeError("Ghidra fixture result was not an inventory array");
    const first = result.value[0];
    if (typeof first !== "object" || first === null || Array.isArray(first))
      throw new TypeError("Ghidra fixture inventory item was not an object");
    const value = first.value;
    if (typeof value !== "string")
      throw new TypeError("Ghidra fixture string value was missing");
    expect(value.length).toBe(64 * 1024 * 1024 + 1);
    expect(value.slice(0, 4)).toBe("xxxx");
    expect(value.slice(-4)).toBe("xxxx");
  });

  it.each([
    ["success", 1],
    ["malformed", 0],
  ] as const)(
    "reports a %s start ready %i times",
    async (mode, expectedCalls) => {
      const launcher = new FixtureLauncher(mode);
      const onReady = vi.fn(async (_signal: AbortSignal) => {});
      const client = clientFor({
        launch: async (session) => {
          const launched = await launcher.launch(session);
          return launched.ok ? ok({ ...launched.value, onReady }) : launched;
        },
      });
      const started = await client.start();
      expect(started.ok).toBe(expectedCalls === 1);
      expect(onReady).toHaveBeenCalledTimes(expectedCalls);
      for (const [signal] of onReady.mock.calls)
        expect(signal).toBeInstanceOf(AbortSignal);
    },
  );

  it("completes the same authenticated handshake over loopback TCP", async () => {
    const launcher = new FixtureLauncher();
    const client = clientFor(launcher, {
      transport: "authenticated-loopback-tcp",
    });

    await expect(client.start()).resolves.toMatchObject({
      ok: true,
      value: {
        target: { sha256: TARGET_SHA256 },
      },
    });
    expect(launcher.endpointPaths[0]).toMatch(/bridge-endpoint\.json$/u);
  });

  it("correlates an admitted inventory request after startup", async () => {
    const client = clientFor(new FixtureLauncher());

    await expect(
      client.callTool("list_procedures", {
        document: null,
      }),
    ).resolves.toMatchObject({
      ok: true,
      value: [
        {
          address: "0x1000",
          value: "fixture_main",
          procedure: { external: false, thunk: false },
        },
      ],
    });
  });

  it.each([
    ["wrong_identity", "protocol"],
    ["malformed", "protocol"],
    ["contradictory", "protocol"],
    ["future_id", "protocol"],
    ["analysis_timeout", "analysis_timeout"],
    ["exit", "process"],
  ] as const)("projects %s startup as %s", async (mode, expectedKind) => {
    const client = clientFor(new FixtureLauncher(mode));
    const result = await client.start();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe(expectedKind);
  });
});

it("reports owner closure to live startup callers without cancelling their signals", async () => {
  const startupLineage = phaseGate();
  const original = ProviderRunLineage.prototype.observe;
  const observe = vi
    .spyOn(ProviderRunLineage.prototype, "observe")
    .mockImplementationOnce(async function (this: ProviderRunLineage, launch) {
      await startupLineage.hold();
      await original.call(this, launch);
    });
  const client = clientFor(new FixtureLauncher(), {
    startupTimeoutMs: 10_000,
  });
  const controllers = [new AbortController(), new AbortController()];
  const waits = controllers.map(({ signal }) => client.start(signal));
  await withVerifierCleanup(async () => {
    await startupLineage.reached(Promise.race(waits), "startup observation");
    const closing = client.close();
    startupLineage.release();
    for (const wait of waits)
      await expect(wait).resolves.toMatchObject({
        ok: false,
        error: {
          kind: "process",
          message: "Ghidra session closed during startup",
        },
      });
    await expect(closing).resolves.toEqual({ ok: true, value: null });
    expect(controllers.every(({ signal }) => !signal.aborted)).toBe(true);
    expect(client.isReady()).toBe(false);
  }, [
    () => startupLineage.release(),
    async () => {
      const result = await client.close();
      if (!result.ok) throw result.error;
    },
    async () => {
      await Promise.allSettled(waits);
    },
    () => observe.mockRestore(),
  ]);
});

it.skipIf(process.platform === "win32")(
  "retains a failed socket-root cleanup owner and the original startup error",
  async () => {
    const parent = join(
      await createTestTempDirectory("rea-ghidra-socket-retry-"),
      "long-".repeat(20),
    );
    await mkdir(parent);
    const roots = new Set<PrivateRuntimeRoot>();
    const originalCreate = PrivateRuntimeRoot.create;
    const originalClose = PrivateRuntimeRoot.prototype.close;
    let allowCleanup = false;
    const create = vi
      .spyOn(PrivateRuntimeRoot, "create")
      .mockImplementation(async (options) => {
        const root = await originalCreate.call(
          PrivateRuntimeRoot,
          options?.prefix === "rea-ghidra-" ? { ...options, parent } : options,
        );
        roots.add(root);
        return root;
      });
    const close = vi
      .spyOn(PrivateRuntimeRoot.prototype, "close")
      .mockImplementation(async function (this: PrivateRuntimeRoot) {
        if (
          !allowCleanup &&
          basename(this.path).startsWith("rea-ghidra-socket-")
        )
          throw new Error("Socket root cleanup denied");
        await originalClose.call(this);
      });
    const launcher = new FixtureLauncher();
    const controller = new AbortController();
    const client = clientFor({
      async launch(session) {
        const launched = await launcher.launch(session);
        if (launcher.processes.length === 1) controller.abort();
        return launched;
      },
    });
    try {
      const first = await client.start(controller.signal);
      expect(first).toMatchObject({
        ok: false,
        error: {
          kind: "cancelled",
          cleanupFailure: { cleanupIncomplete: true },
        },
      });
      if (first.ok) throw new Error("Expected retained cleanup");
      const socketRoot = [...roots].find(({ path }) =>
        basename(path).startsWith("rea-ghidra-socket-"),
      );
      if (socketRoot === undefined)
        throw new Error("Expected a separate socket root");
      await expectRemoved(launcher.runtimeRoots[0]);
      expect(first.error.cleanupFailure?.cleanupResources).toEqual([
        socketRoot.path,
      ]);
      await expect(access(socketRoot.path)).resolves.toBeUndefined();
      const retry = await client.start();
      if (retry.ok) throw new Error("Restart lost the retained socket root");
      expect(retry.error).toBe(first.error);
      expect(launcher.processes).toHaveLength(1);
      expect(client.operationHealthSnapshot()).toMatchObject({
        state: "unknown",
        retryAction: "unknown",
      });
      allowCleanup = true;
      await expect(client.close()).resolves.toEqual({
        ok: true,
        value: null,
      });
      expect(first.error.cleanupFailure?.cleanupResources).toEqual([]);
      await expect(access(socketRoot.path)).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(client.start()).resolves.toMatchObject({ ok: true });
      expect(launcher.processes).toHaveLength(2);
    } finally {
      allowCleanup = true;
      await client.close();
      for (const root of roots) await originalClose.call(root);
      create.mockRestore();
      close.mockRestore();
    }
  },
);

it.each([0, 1])(
  "cancels startup waiter %s without interrupting its peer",
  async (cancelledIndex) => {
    const sharedLaunch = phaseGate();
    const launcher = new FixtureLauncher();
    const client = clientFor(
      {
        async launch(session) {
          await sharedLaunch.hold();
          return launcher.launch(session);
        },
      },
      { startupTimeoutMs: 10_000 },
    );
    const controllers = [new AbortController(), new AbortController()];
    const waits = controllers.map(({ signal }) => client.start(signal));
    try {
      await sharedLaunch.reached(Promise.race(waits), "shared Ghidra launch");
      let cancelled: Awaited<ReturnType<GhidraClient["start"]>> | undefined;
      void waits[cancelledIndex]?.then((result) => {
        cancelled = result;
      });
      controllers[cancelledIndex]?.abort();
      await waitFor(() =>
        expect(cancelled).toMatchObject({
          ok: false,
          error: { kind: "cancelled" },
        }),
      );
      expect(launcher.processes).toHaveLength(0);
      sharedLaunch.release();
      await expect(waits[1 - cancelledIndex]).resolves.toMatchObject({
        ok: true,
      });
      expect(launcher.processes).toHaveLength(1);
      expect(client.isReady()).toBe(true);
    } finally {
      sharedLaunch.release();
      await Promise.all(waits);
    }
  },
);

it("retains startup failure and cleans up when lineage observation rejects", async () => {
  const cause = new TypeError("Lineage reader rejected");
  const observe = vi.spyOn(ProviderRunLineage.prototype, "observe");
  onTestFinished(() => observe.mockRestore());
  observe.mockRejectedValueOnce(cause);
  const launcher = new FixtureLauncher();
  const client = clientFor(launcher);

  const result = await client.start();
  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: "start",
      message: "Ghidra process lineage observation failed",
    },
  });
  if (result.ok) throw new Error("Expected lineage observation failure");
  expect(result.error.cause).toBe(cause);
  const child = launcher.processes[0];
  if (child === undefined) throw new Error("fixture child was not launched");
  await expect(waitForChildExit(child, 5_000)).resolves.toBe(true);
  await expectRemoved(launcher.runtimeRoots[0]);
  expect(client.isReady()).toBe(false);
  await expect(client.start()).resolves.toMatchObject({ ok: true });
  expect(launcher.processes).toHaveLength(2);
});

it("cleans up when the final waiter cancels during lineage observation", async () => {
  const lineageObservation = phaseGate();
  const originalObserve = ProviderRunLineage.prototype.observe;
  const observe = vi.spyOn(ProviderRunLineage.prototype, "observe");
  onTestFinished(() => observe.mockRestore());
  observe.mockImplementationOnce(async function (
    this: ProviderRunLineage,
    launch,
  ) {
    await lineageObservation.hold();
    return await originalObserve.call(this, launch);
  });

  const launcher = new FixtureLauncher();
  const client = clientFor(launcher);
  const controller = new AbortController();
  const starting = client.start(controller.signal);
  await lineageObservation.reached(starting, "lineage observation");
  const child = launcher.processes[0];
  if (child === undefined) throw new Error("fixture child was not launched");

  controller.abort();
  lineageObservation.release();

  await expect(starting).resolves.toMatchObject({
    ok: false,
    error: { kind: "cancelled" },
  });
  await expect(waitForChildExit(child, 5_000)).resolves.toBe(true);
  await expectRemoved(launcher.runtimeRoots[0]);
  await expect(client.callToolIfReady("list_strings", {})).resolves.toBe(
    undefined,
  );

  await expect(client.start()).resolves.toMatchObject({ ok: true });
  expect(launcher.processes).toHaveLength(2);
});

it("cancels a retry waiter without taking ownership of startup cleanup", async () => {
  const retryLaunch = phaseGate();
  let markStartupAborted: (() => void) | undefined;
  const startupAborted = new Promise<void>((resolve) => {
    markStartupAborted = resolve;
  });
  const launcher = new FixtureLauncher();
  const client = clientFor({
    async launch(session, options) {
      options?.signal?.addEventListener("abort", () => markStartupAborted?.(), {
        once: true,
      });
      await retryLaunch.hold();
      return launcher.launch(session);
    },
  });
  const firstController = new AbortController();
  const first = client.start(firstController.signal);
  let retry: ReturnType<typeof client.start> | undefined;
  try {
    await retryLaunch.reached(first, "retried Ghidra launch");
    firstController.abort();
    await startupAborted;

    const retryController = new AbortController();
    retry = client.start(retryController.signal);
    retryController.abort();
    await expect(retry).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled" },
    });
  } finally {
    retryLaunch.release();
    await Promise.allSettled([first, retry]);
  }
  await expect(first).resolves.toMatchObject({
    ok: false,
    error: { kind: "cancelled" },
  });
  expect(launcher.processes).toHaveLength(1);
  const child = launcher.processes[0];
  if (child === undefined) throw new Error("fixture child was not launched");
  await expect(waitForChildExit(child, 5_000)).resolves.toBe(true);
  await expectRemoved(launcher.runtimeRoots[0]);
});

it("applies one startup deadline and removes the private runtime", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const launcher = new FixtureLauncher("silent");
  const client = clientFor(launcher, { startupTimeoutMs: 30 });

  const pending = client.start();
  const child = await launcher.started;
  await vi.advanceTimersByTimeAsync(30);
  const result = await waitFor(() => pending);
  vi.useRealTimers();

  expect(result).toMatchObject({
    ok: false,
    error: {
      kind: "timeout",
      timeoutMs: 30,
      diagnostics: { elapsed_ms: expect.any(Number) },
    },
  });
  if (!result.ok)
    expect(result.error.diagnostics.elapsed_ms).toBeGreaterThanOrEqual(30);
  await expectRemoved(launcher.runtimeRoots[0]);
  await client.close();
  await expect(waitForExit(child)).resolves.toBe(true);
});

it.skipIf(process.platform === "win32")(
  "keeps the observed startup expiry while a target copy finishes",
  async () => {
    const launch = vi.fn<GhidraLauncher["launch"]>();
    const client = clientFor({ launch }, { startupTimeoutMs: 250 });
    const probe = await open(fixturePath, "r");
    const prototype = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const original = prototype.read;
    const snapshotRead = phaseGate<FileHandle>();
    const read = vi
      .spyOn(prototype, "read")
      .mockImplementationOnce(async function (
        this: FileHandle,
        ...args: Parameters<FileHandle["read"]>
      ) {
        await snapshotRead.hold(this);
        return Reflect.apply(original, this, args);
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const pending = client.start();
    try {
      const source = await snapshotRead.reached(pending, "startup target copy");
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(50);
      snapshotRead.release();
      await expect(pending).resolves.toMatchObject({
        ok: false,
        error: {
          kind: "timeout",
          timeoutMs: 250,
          diagnostics: { elapsed_ms: 250 },
        },
      });
      expect(source.fd).toBe(-1);
      expect(launch).not.toHaveBeenCalled();
    } finally {
      snapshotRead.release();
      try {
        await pending;
      } finally {
        vi.useRealTimers();
        read.mockRestore();
        await client.close();
      }
    }
  },
);

it("returns an elapsed startup again until its deadline changes or the client closes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  let deadlineMs = 30;
  const launch = vi.fn<GhidraLauncher["launch"]>();
  const client = clientFor(
    { launch },
    {
      startupTimeoutMs: 30,
      readStartupTimeoutMs: () => deadlineMs,
    },
  );
  const elapse = async () => {
    const fixture = new FixtureLauncher("silent");
    launch.mockImplementationOnce((session) => fixture.launch(session));
    const pending = client.start();
    await awaitAcknowledgement(
      fixture.started,
      pending,
      "silent fixture spawn",
    );
    await vi.advanceTimersByTimeAsync(deadlineMs);
    return waitFor(() => pending);
  };

  const first = await elapse();
  expect(first).toMatchObject({
    ok: false,
    error: { kind: "timeout", timeoutMs: 30 },
  });
  const repeated = await client.start();
  expect(launch).toHaveBeenCalledTimes(1);
  expect(repeated).toEqual(first);

  deadlineMs = 40;
  await expect(elapse()).resolves.toMatchObject({
    ok: false,
    error: { kind: "timeout", timeoutMs: 40 },
  });
  expect(launch).toHaveBeenCalledTimes(2);

  await client.close();
  await expect(elapse()).resolves.toMatchObject({
    ok: false,
    error: { kind: "timeout", timeoutMs: 40 },
  });
  vi.useRealTimers();
  expect(launch).toHaveBeenCalledTimes(3);
});

it("forgets an elapsed startup that a close interrupted during its cleanup", async () => {
  const fixture = new FixtureLauncher("silent");
  const elapsedCleanup = phaseGate();
  let launches = 0;
  const launcher: GhidraLauncher = {
    launch: async (session) => {
      const launched = await fixture.launch(session);
      if (!launched.ok) return launched;
      const held = ++launches === 1;
      return ok({
        ...launched.value,
        cleanup: async () => {
          if (held) await elapsedCleanup.hold();
          const child = launched.value.process;
          if (child.exitCode === null && child.signalCode === null)
            child.kill("SIGKILL");
          await waitForChildExit(child, 5_000);
          return { cleaned: true as const, signaled: true };
        },
      });
    },
  };
  const client = clientFor(launcher, { startupTimeoutMs: 200 });
  const pending = client.start();
  await elapsedCleanup.reached(pending, "elapsed startup cleanup");
  const closing = client.close();
  elapsedCleanup.release();
  const elapsed = await pending;
  expect(elapsed).toMatchObject({ ok: false, error: { kind: "timeout" } });
  await expect(closing).resolves.toEqual({ ok: true, value: null });

  const retry = await client.start();
  if (elapsed.ok || retry.ok) throw new Error("Expected startup failures");
  expect(retry.error).not.toBe(elapsed.error);
  expect(retry.error.kind).toBe("timeout");
  expect(fixture.runtimeRoots).toHaveLength(2);
});

it("cancels startup promptly and leaves no project or process", async () => {
  const launcher = new FixtureLauncher("silent");
  const client = clientFor(launcher, { startupTimeoutMs: 10_000 });
  const controller = new AbortController();
  const pending = client.start(controller.signal);
  const process_ = await launcher.started;
  controller.abort();

  const result = await pending;

  expect(result).toMatchObject({ ok: false, error: { kind: "cancelled" } });
  await expectRemoved(launcher.runtimeRoots[0]);
  await client.close();
  await expect(waitForExit(process_)).resolves.toBe(true);
});

describe("GhidraClient established requests", () => {
  it("preserves an expired ping deadline through the request queue", async () => {
    const client = clientFor(new FixtureLauncher());
    await expect(client.start()).resolves.toMatchObject({ ok: true });

    await expect(client.ping({ timeoutMs: 0 })).resolves.toMatchObject({
      ok: false,
      error: { kind: "timeout", timeoutMs: 0 },
    });
  });

  it("fails an established function request when the provider process exits", async () => {
    const client = clientFor(new FixtureLauncher("exit_tools"));
    await expect(client.start()).resolves.toMatchObject({ ok: true });

    await expect(
      client.callTool("procedure_pseudo_code", {
        document: null,
        procedure: "fixture_main",
      }),
    ).resolves.toMatchObject({ ok: false, error: { kind: "process" } });
  });
});

describe("GhidraClient runtime removal failures", () => {
  it
    .skipIf(process.platform === "win32" || process.getuid?.() === 0)
    .each(["close", "active cancellation"] as const)(
    "retains a runtime root after %s cleanup failure and removes it on retry",
    async (stage) => {
      const launcher = new FixtureLauncher(
        stage === "active cancellation" ? "hang_tools" : "success",
      );
      const client = clientFor(launcher, { cancelGrace: UNANSWERED_GRACE });
      await expect(client.start()).resolves.toMatchObject({ ok: true });
      const runtimeRoot = launcher.runtimeRoots[0] ?? "";
      await chmod(runtimeRoot, 0o500);
      try {
        if (stage === "close") {
          await expect(client.close()).resolves.toMatchObject({
            ok: false,
            error: {
              cleanupIncomplete: true,
              cleanupResources: [runtimeRoot],
              diagnostics: { leftover_paths: [runtimeRoot] },
            },
          });
        } else {
          const controller = new AbortController();
          const active = client.callTool(
            "procedure_pseudo_code",
            { document: null, procedure: "fixture_main" },
            { signal: controller.signal },
          );
          await waitFor(() =>
            expect(launcher.requests).toContain("procedure_pseudo_code"),
          );
          const queued = client.callTool("procedure_info", {
            document: null,
            procedure: "fixture_main",
          });
          controller.abort();
          await expect(active).resolves.toMatchObject({
            ok: false,
            error: {
              kind: "cancelled",
              cleanupFailure: {
                cleanupIncomplete: true,
                cleanupResources: [runtimeRoot],
                diagnostics: { leftover_paths: [runtimeRoot] },
              },
            },
          });
          await expect(queued).resolves.toMatchObject({
            ok: false,
            error: { kind: "process" },
          });
        }
        expect(client.cancellationResets).toBe(stage === "close" ? 0 : 1);
        await expect(access(runtimeRoot)).resolves.toBeUndefined();
        expect(client.operationHealthSnapshot()).toMatchObject({
          state: "unknown",
        });
      } finally {
        await chmod(runtimeRoot, 0o700);
      }

      await expect(client.close()).resolves.toEqual({ ok: true, value: null });
      expect(client.cancellationResets).toBe(stage === "close" ? 0 : 1);
      expect(client.operationHealthSnapshot()).toBeUndefined();
      await expect(access(runtimeRoot)).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
  );

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "keeps a finished export failure across a failed runtime removal and its retry",
    async () => {
      const root = await createTestTempDirectory("ghidra-diagnostics-");
      const launcher = new FixtureLauncher("remote_error");
      const client = clientFor(launcher, { diagnosticsDir: root });
      const result = await client.callTool("list_procedures", {
        document: null,
        offset: 0,
        limit: 500,
      });
      if (result.ok) throw new Error("Expected remote lookup failure");
      const path = result.error.diagnostics.diagnostics_export_path;
      if (typeof path !== "string")
        throw new Error("Missing diagnostic export path");
      await writeFile(join(path, "manifest.json"), "occupied");
      const runtimeRoot = launcher.runtimeRoots[0] ?? "";
      await chmod(runtimeRoot, 0o500);
      try {
        await expect(client.close()).resolves.toMatchObject({
          ok: false,
          error: {
            cleanupIncomplete: true,
            diagnostics: { diagnostics_export_path: path },
          },
        });
      } finally {
        await chmod(runtimeRoot, 0o700);
      }
      await expect(client.close()).resolves.toMatchObject({
        ok: false,
        error: { _tag: "ProviderAdapterError", operation: "diagnostic_export" },
      });
      await expect(client.close()).resolves.toEqual({ ok: true, value: null });
    },
  );
});

describe("GhidraClient cleanup and diagnostics", () => {
  it("makes double close idempotent and releases its process runtime", async () => {
    const launcher = new FixtureLauncher();
    const client = clientFor(launcher);
    const started = await client.start();
    if (!started.ok) throw started.error;

    await Promise.all([client.close(), client.close()]);
    await client.close();

    await expectRemoved(launcher.runtimeRoots[0]);
    const process_ = launcher.processes[0];
    expect(exited(process_)).toBe(true);
    if (process_ === undefined)
      throw new Error("Fixture process was not captured");
  });

  it("retains actionable runtime coordinates after successful cleanup", async () => {
    const launcher = new FixtureLauncher();
    const client = clientFor(launcher, {
      runId: "11111111-1111-4111-8111-111111111111",
    });
    expect(client.operationHealthSnapshot()).toBeUndefined();
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    expect(client.operationHealthSnapshot()).toBeUndefined();
    const child = await launcher.started;

    await client.close();

    expect(client.operationHealthSnapshot()).toBeUndefined();
    expect(client.diagnostics()).toMatchObject({
      runtime_root: launcher.runtimeRoots[0],
      transport: HOST_TRANSPORT,
      endpoint_path: launcher.endpointPaths[0],
      project_root: join(launcher.runtimeRoots[0] ?? "", "project"),
      process_id: child.pid,
      exit_code: child.exitCode,
      run_id: "11111111-1111-4111-8111-111111111111",
    });
    await expectRemoved(launcher.runtimeRoots[0]);
  });

  it("bounds long-lived launcher diagnostics without interrupting the session", async () => {
    const launcher = new FixtureLauncher("diagnostic_output");
    const client = clientFor(launcher);
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    await expect(
      client.callTool("list_strings", { document: null }),
    ).resolves.toMatchObject({ ok: true });

    await waitFor(() => {
      expect(client.diagnostics()).toMatchObject({
        diagnostic_truncated: true,
      });
    });
    const diagnostics = client.diagnostics();
    const stdout = diagnostics.stdout as {
      bytes: number;
      retained_bytes: number;
      text: string;
    };
    const stderr = diagnostics.stderr as {
      bytes: number;
      retained_bytes: number;
      text: string;
    };
    expect(stdout.bytes + stderr.bytes).toBeGreaterThan(
      GHIDRA_PROCESS_DIAGNOSTIC_BYTES,
    );
    expect(stdout.retained_bytes + stderr.retained_bytes).toBeLessThanOrEqual(
      GHIDRA_PROCESS_DIAGNOSTIC_BYTES,
    );
    expect(stdout.bytes).toBeGreaterThanOrEqual(stdout.retained_bytes);
    expect(stderr.bytes).toBeGreaterThanOrEqual(stderr.retained_bytes);
    expect(JSON.stringify(diagnostics)).not.toContain(launcher.tokens[0] ?? "");
    expect(`${stdout.text}${stderr.text}`).toContain("[REDACTED]");
    expect(
      stderr.text.endsWith(
        "source=/tmp/local-evidence.bin?cursor=keep&[REDACTED]",
      ),
    ).toBe(true);

    await client.close();
    expect(exited(launcher.processes[0])).toBe(true);
    await expectRemoved(launcher.runtimeRoots[0]);
  });

  it("retains actionable diagnostics without retaining its token", async () => {
    const launcher = new FixtureLauncher("exit");
    const events: GhidraDiagnostic[] = [];
    const client = clientFor(launcher, {
      onDiagnostic: (event) => events.push(event),
    });
    const result = await client.start();
    expect(result.ok).toBe(false);
    if (result.ok) return;

    const encoded = JSON.stringify(result.error.diagnostics);
    expect(result.error.diagnostics.target_path).toBe(fixturePath);
    expect(encoded).toContain(PROFILE_DIGEST);
    expect(encoded).not.toContain(launcher.tokens[0] ?? "missing-token");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "launcher-exit" }),
    );
  });
});

const exited = (process_: ChildProcess | undefined): boolean =>
  process_ !== undefined &&
  (process_.exitCode !== null || process_.signalCode !== null);

const waitForExit = async (
  process_: ChildProcess | undefined,
): Promise<boolean> => {
  return process_ !== undefined && waitForChildExit(process_, 10_000);
};

describe("GhidraClient rejected requests", () => {
  it("redacts authentication after failed startup cleanup and retry", async () => {
    const fixture = new FixtureLauncher();
    const tokens: string[] = [];
    const launcher: GhidraLauncher = {
      launch: async (session) => {
        tokens.push(session.token);
        if (tokens.length === 1)
          throw new Error("Launch rejected before process creation");
        return fixture.launch(session);
      },
    };
    let rejectCompletion = false;
    const logger = pino(
      {
        level: "debug",
        hooks: {
          logMethod(args, method) {
            const fields = args[0];
            if (
              rejectCompletion &&
              typeof fields === "object" &&
              fields !== null &&
              "method" in fields &&
              fields.method === "list_procedures"
            )
              throw new Error(
                `Late failure ${tokens.join(" ")} /tmp/public-fixture`,
              );
            method.apply(this, args);
          },
        },
      },
      { write: () => undefined },
    );
    const client = clientFor(launcher, { logger });
    await expect(client.start()).resolves.toMatchObject({
      ok: false,
      error: { kind: "start" },
    });
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    expect(tokens).toHaveLength(2);
    rejectCompletion = true;
    const result = await client.callTool("list_procedures", { document: null });
    expect(result).toMatchObject({
      ok: false,
      error: {
        diagnostics: {
          failure_cause: {
            message: "Late failure [REDACTED] [REDACTED] /tmp/public-fixture",
          },
        },
      },
    });
    if (result.ok) throw new Error("Expected late failure");
    for (const token of tokens)
      expect(JSON.stringify(result.error.diagnostics)).not.toContain(token);
  });

  it("retains an unexpected wire rejection and continues serial requests", async () => {
    const launcher = new FixtureLauncher();
    const cause = Object.assign(new TypeError("Request completion rejected"), {
      code: "ECOMPLETION",
    });
    let rejectCompletion = true;
    const logger = pino(
      {
        level: "debug",
        hooks: {
          logMethod(args, method) {
            const fields = args[0];
            if (
              rejectCompletion &&
              typeof fields === "object" &&
              fields !== null &&
              "method" in fields &&
              fields.method === "list_procedures"
            ) {
              rejectCompletion = false;
              throw cause;
            }
            method.apply(this, args);
          },
        },
      },
      { write: () => undefined },
    );
    const client = clientFor(launcher, { logger });
    const first = client.callTool("list_procedures", { document: null });
    const second = client.callTool("list_procedures", { document: null });
    const result = await first;
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "protocol",
        diagnostics: {
          failure_cause: {
            name: "TypeError",
            message: cause.message,
            code: "ECOMPLETION",
          },
        },
      },
    });
    if (result.ok) throw new Error("Expected rejected request");
    expect(result.error.cause).toBe(cause);
    await expect(second).resolves.toMatchObject({ ok: true });
  });
});

describe("GhidraClient process output drain before startup failure", () => {
  const oomeOutput = [
    "ERROR Abort due to Headless analyzer error: Java heap space (HeadlessAnalyzer) java.lang.OutOfMemoryError:",
    "\tat ghidra.app.plugin.core.analysis.GolangSymbolAnalyzer.applyTo",
  ].join("\n");

  it("captures deferred stdio from a child that exited before supervision", async () => {
    const { launcher, finishOutput } = preExitedProcessLauncher({
      output: oomeOutput,
      closeOutput: true,
    });
    onTestFinished(finishOutput);
    const client = clientFor(launcher, { startupTimeoutMs: 5_000 });
    const result = await client.start();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("process");
    expect(result.error.diagnostics).toMatchObject({
      exit_code: 73,
      stdout: { text: oomeOutput },
      failure_output: { complete: true, stdout: { text: oomeOutput } },
    });
    expect(result.error.diagnostics).not.toHaveProperty(
      "output_incomplete",
      true,
    );
  });

  it("bounds an output stream that never closes and marks its snapshot incomplete", async () => {
    const { launcher, finishOutput } = preExitedProcessLauncher({
      output: oomeOutput,
      closeOutput: false,
    });
    onTestFinished(finishOutput);
    const client = clientFor(launcher, { startupTimeoutMs: 5_000 });
    const result = await client.start();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.diagnostics).toMatchObject({
      exit_code: 73,
      output_incomplete: true,
      stdout: { text: oomeOutput },
    });
  });

  it("drains output under a finalize budget after the startup deadline expires", async () => {
    const { launcher, finishOutput } = preExitedProcessLauncher({
      output: oomeOutput,
      closeOutput: true,
      outputDelayMs: 700,
    });
    onTestFinished(finishOutput);
    const client = clientFor(launcher, { startupTimeoutMs: 400 });
    const result = await client.start();

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.diagnostics).toMatchObject({
      exit_code: 73,
      stdout: { text: oomeOutput },
      failure_output: { complete: true, stdout: { text: oomeOutput } },
    });
    expect(result.error.diagnostics).not.toHaveProperty(
      "output_incomplete",
      true,
    );
  });

  it("preserves an observed process exit when cancellation interrupts diagnostic drain", async () => {
    const { launcher, finishOutput } = preExitedProcessLauncher({
      output: oomeOutput,
      closeOutput: true,
      outputDelayMs: 150,
    });
    onTestFinished(finishOutput);
    const controller = new AbortController();
    let abortScheduled = false;
    const client = clientFor(launcher, {
      startupTimeoutMs: 5_000,
      onDiagnostic: (event) => {
        if (event.type !== "launcher-exit" || abortScheduled) return;
        abortScheduled = true;
        setTimeout(() => controller.abort(), 25);
      },
    });
    const result = await client.start(controller.signal);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("process");
    expect(result.error.diagnostics).toMatchObject({
      exit_code: 73,
      output_incomplete: true,
    });
  });
});

describe("GhidraClient operation-scoped failure output", () => {
  it("keeps earlier successful-operation OOME in history but out of later failure evidence", async () => {
    const client = clientFor(new FixtureLauncher("old_oom_then_malformed"));
    const started = await client.start();
    if (!started.ok) throw started.error;

    const earlier = await client.callTool("list_documents", {});
    expect(earlier.ok).toBe(true);
    const later = await client.callTool("list_procedures", {});
    expect(later.ok).toBe(false);
    if (later.ok) return;

    expect(later.error.kind).toBe("protocol");
    expect(later.error.diagnostics.stderr).toMatchObject({
      text: expect.stringContaining("java.lang.OutOfMemoryError:"),
    });
    expect(later.error.diagnostics.failure_output).toMatchObject({
      complete: false,
      stdout: { text: "" },
      stderr: { text: "Current operation diagnostic: 雪\n" },
    });
  });
});

describe("GhidraClient shutdown diagnostics", () => {
  it("logs an unexpected shutdown rejection and still removes its process and runtime", async () => {
    const launcher = new FixtureLauncher();
    const logs: string[] = [];
    const logger = pino(
      {
        level: "debug",
        hooks: {
          logMethod(args, method) {
            const fields = args[0];
            if (
              typeof fields === "object" &&
              fields !== null &&
              "method" in fields &&
              fields.method === "shutdown"
            )
              throw Object.assign(
                new Error(
                  `Shutdown rejected ${launcher.tokens[0]} /tmp/password-fixture`,
                ),
                { code: "ESHUTDOWN" },
              );
            method.apply(this, args);
          },
        },
      },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    const client = clientFor(launcher, { logger });
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    await expect(client.close()).resolves.toEqual({ ok: true, value: null });
    const warning: unknown[] = logs.map((line) => JSON.parse(line));
    expect(warning).toContainEqual(
      expect.objectContaining({
        status: "failed",
        kind: "process",
        message: "Ghidra shutdown request failed",
        diagnostics: expect.objectContaining({
          failure_cause: {
            name: "Error",
            message: "Shutdown rejected [REDACTED] /tmp/password-fixture",
            code: "ESHUTDOWN",
          },
        }),
      }),
    );
    expect(logs.join("")).not.toContain(launcher.tokens[0]);
    await expectRemoved(launcher.runtimeRoots[0]);
    await expect(waitForExit(launcher.processes[0])).resolves.toBe(true);
  });

  it.each([
    "shutdown_error",
    "invalid_shutdown_ack",
    "missing_shutdown_ack",
  ] as const)("keeps cleanup best effort for %s", async (mode) => {
    const launcher = new FixtureLauncher(mode);
    const logs: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    const client = clientFor(launcher, { logger });
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    await expect(client.close()).resolves.toEqual({ ok: true, value: null });
    const warning: unknown[] = logs.map((line) => JSON.parse(line));
    expect(warning).toContainEqual(
      expect.objectContaining({
        msg: "Ghidra bridge shutdown was not confirmed",
        status:
          mode === "invalid_shutdown_ack"
            ? "invalid-acknowledgement"
            : "failed",
      }),
    );
    if (mode === "missing_shutdown_ack") {
      expect(warning).toContainEqual(
        expect.objectContaining({
          kind: "process",
          message: "Ghidra bridge socket closed",
        }),
      );
    }
    if (mode === "shutdown_error") {
      expect(warning).toContainEqual(
        expect.objectContaining({
          kind: "remote",
          diagnostics: expect.objectContaining({
            remote_code: "shutdown_fixture_failure",
            remote_message:
              "Shutdown denied for [REDACTED]: /tmp/password-fixture http://localhost/secret?token=public-value",
          }),
        }),
      );
    }
    expect(logs.join("")).not.toContain(launcher.tokens[0]);
    await expectRemoved(launcher.runtimeRoots[0]);
    await expect(waitForExit(launcher.processes[0])).resolves.toBe(true);
  });
});

it.each([
  ["wrong_identity", "protocol"],
  ["import_identity_unavailable", "admission"],
] as const)(
  "preserves %s and retained Ghidra cleanup until a verified retry",
  async (mode, kind) => {
    const fixture = new FixtureLauncher(mode);
    let cleanupAllowed = false;
    let cleanupAttempts = 0;
    const launcher: GhidraLauncher = {
      launch: async (session) => {
        const launched = await fixture.launch(session);
        if (!launched.ok) return launched;
        return ok({
          ...launched.value,
          cleanup: async () => {
            cleanupAttempts += 1;
            return cleanupAllowed
              ? { cleaned: true as const, signaled: false }
              : {
                  cleaned: false as const,
                  reason: "fixture process cleanup unconfirmed",
                };
          },
        });
      },
    };
    const client = clientFor(launcher);
    onTestFinished(async () => {
      cleanupAllowed = true;
      await client.close();
    });
    const failed = await client.start();
    expect(failed).toMatchObject({
      ok: false,
      error: { kind, cleanupFailure: { cleanupIncomplete: true } },
    });
    if (failed.ok) throw new Error("Expected failed startup");
    if (mode === "import_identity_unavailable")
      expect(failed.error.cause).toMatchObject({ code: mode });
    const runtime = fixture.runtimeRoots[0];
    if (runtime === undefined)
      throw new Error("Fixture runtime was not captured");
    await access(runtime);
    expect(cleanupAttempts).toBe(1);
    expect(await client.close()).toMatchObject({
      ok: false,
      error: { cleanupIncomplete: true },
    });
    cleanupAllowed = true;
    expect(await client.close()).toEqual(ok(null));
    expect(failed.error.cleanupFailure?.cleanupIncomplete).toBe(false);
    expect(cleanupAttempts).toBe(3);
    await expect(access(runtime)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("retains the identity refusal when cancellation arrives during final startup cleanup", async () => {
  const fixture = new FixtureLauncher("import_identity_mismatch");
  const identityRefusalCleanup = phaseGate();
  const launcher: GhidraLauncher = {
    launch: async (session) => {
      const launched = await fixture.launch(session);
      if (!launched.ok) return launched;
      return ok({
        ...launched.value,
        cleanup: async () => {
          await identityRefusalCleanup.hold();
          return { cleaned: true as const, signaled: false };
        },
      });
    },
  };
  const client = clientFor(launcher, { startupTimeoutMs: 10_000 });
  const controller = new AbortController();
  const started = client.start(controller.signal);
  await withVerifierCleanup(async () => {
    await identityRefusalCleanup.reached(started, "identity refusal cleanup");
    controller.abort("cancel during final cleanup");
    identityRefusalCleanup.release();
    const result = await started;
    if (result.ok) throw new Error("Expected the earlier identity refusal");
    expect(result.error.kind).toBe("admission");
    expect(result.error.cause).toMatchObject({
      code: "import_identity_mismatch",
    });
    expect(client.isReady()).toBe(false);
    await expectRemoved(fixture.runtimeRoots[0]);
  }, [
    () => identityRefusalCleanup.release(),
    async () => {
      await client.close();
    },
  ]);
});

describe.skipIf(process.platform === "win32")(
  "Ghidra launcher rollback ownership",
  () => {
    it.each([
      ["ownership manifest write failure", false, "start"],
      ["cancellation after process creation", true, "cancelled"],
    ] as const)(
      "retains the original process and runtime roots after %s until cleanup succeeds",
      async (failureMode, cancelAfterSpawn, expectedKind) => {
        const root = await createTestTempDirectory("rea-ghidra-rollback-");
        const java = join(root, "jdk", "bin", "java");
        await mkdir(join(root, "jdk", "bin"), { recursive: true });
        await writeFile(
          java,
          "#!/usr/bin/env node\n// LaunchSupport fixture emits no optional values.\n",
        );
        await chmod(java, 0o755);

        const controller = new AbortController();
        let cleanupAllowed = false;
        let child: ChildProcess | undefined;
        let runtimeRoot: string | undefined;
        const headless = new GhidraHeadlessLauncher({
          environment: process.env,
          javaHome: join(root, "jdk"),
          analyzeHeadlessPath: "/unused/ghidra/support/analyzeHeadless",
          configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
          bridgeScriptPath: "/unused/rea/ReaGhidraBridge.java",
          spawnProcess: async ({ runId }) => {
            const spawned = spawn(
              process.execPath,
              ["-e", "setInterval(() => {}, 1000)"],
              { detached: true, stdio: ["ignore", "pipe", "pipe"] },
            );
            child = spawned;
            await new Promise<void>((resolve, reject) => {
              spawned.once("spawn", () => resolve());
              spawned.once("error", reject);
            });
            if (cancelAfterSpawn)
              controller.abort(new Error("rollback cancellation fixture"));
            const pid = spawned.pid;
            if (pid === undefined) throw new Error("fixture child has no PID");
            return {
              process: spawned,
              ownership: {
                runId,
                leaderPid: pid,
                processGroupId: pid,
                expectedParentPid: process.pid,
              },
              cleanup: async () => {
                if (!cleanupAllowed)
                  return {
                    cleaned: false as const,
                    reason: `${failureMode} cleanup is still unavailable`,
                  };
                if (spawned.exitCode === null && spawned.signalCode === null)
                  spawned.kill("SIGTERM");
                const exited = await waitForChildExit(spawned, 5_000);
                return exited
                  ? { cleaned: true as const, signaled: true }
                  : {
                      cleaned: false as const,
                      reason: "fixture child did not exit",
                    };
              },
            };
          },
        });
        const launcher: GhidraLauncher = {
          async launch(session, options) {
            runtimeRoot = session.runtimeRoot;
            if (!cancelAfterSpawn)
              await mkdir(join(session.runtimeRoot, "ownership.json"));
            return headless.launch(session, options);
          },
        };
        const client = clientFor(launcher, { startupTimeoutMs: 10_000 });
        onTestFinished(async () => {
          cleanupAllowed = true;
          await client.close();
        });

        const started = await client.start(
          cancelAfterSpawn ? controller.signal : undefined,
        );
        expect(started).toMatchObject({
          ok: false,
          error: {
            kind: expectedKind,
            cleanupFailure: { cleanupIncomplete: true },
          },
        });
        if (started.ok) throw new Error("expected startup rollback failure");
        expect(started.error.message).toContain(
          cancelAfterSpawn ? "startup was cancelled" : "headless launch failed",
        );
        if (!cancelAfterSpawn)
          expect(started.error.message).toContain("ownership.json");
        if (runtimeRoot === undefined || child === undefined)
          throw new Error("fixture did not retain the started process owner");
        await access(runtimeRoot);
        expect(child.exitCode).toBeNull();
        expect(child.signalCode).toBeNull();

        cleanupAllowed = true;
        await expect(client.close()).resolves.toEqual(ok(null));
        await expect(access(runtimeRoot)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await expect(waitForExit(child)).resolves.toBe(true);
      },
    );
  },
);

it("reconnects a dropped preauthentication loopback socket within the original startup deadline", async () => {
  const launcher = new FixtureLauncher("reject_first_connection");
  const client = clientFor(launcher, {
    transport: "authenticated-loopback-tcp",
  });
  const started = await client.start();
  expect(started.ok).toBe(true);
  expect(launcher.processes).toHaveLength(1);
  const result = await client.callToolIfReady("list_strings", {});
  expect(result).toMatchObject({ ok: true });
});

it("bounds retries when loopback preauthentication keeps failing", async () => {
  const launcher = new FixtureLauncher("reject_all_connections");
  const client = clientFor(launcher, {
    transport: "authenticated-loopback-tcp",
  });
  expect(await client.start()).toMatchObject({
    ok: false,
    error: { kind: "process" },
  });
  expect(launcher.processes).toHaveLength(1);
  await expect(waitForChildExit(launcher.processes[0]!, 5_000)).resolves.toBe(
    true,
  );
});

it.each([null, "caller stopped", new Error("caller stopped")])(
  "retains cancellation reasons before admission, in the queue, and on the wire (%j)",
  async (reason) => {
    const launcher = new FixtureLauncher("hang_tools");
    const client = clientFor(launcher, { cancelGrace: UNANSWERED_GRACE });
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    const activeController = new AbortController();
    const active = client.callTool(
      "procedure_pseudo_code",
      { document: null, procedure: "fixture_main" },
      { signal: activeController.signal },
    );
    await waitFor(() =>
      expect(launcher.requests).toContain("procedure_pseudo_code"),
    );
    const queuedController = new AbortController();
    const queued = client.callToolIfReady(
      "procedure_info",
      { document: null, procedure: "fixture_main" },
      { signal: queuedController.signal },
    );
    queuedController.abort(reason);
    const preAborted = client.callToolIfReady(
      "procedure_info",
      { document: null, procedure: "fixture_main" },
      { signal: queuedController.signal },
    );
    const waiting = client.callToolIfReady("list_procedures", {});
    try {
      for (const result of await Promise.all([queued, preAborted])) {
        if (result?.ok !== false)
          throw new Error("Expected waiting caller cancellation");
        expect(result.error.kind).toBe("cancelled");
        expect(result.error.cancellation?.reason).toBe(reason);
      }
      expect(client.cancellationResets).toBe(0);
      expect(launcher.requests).not.toContain("procedure_info");
    } finally {
      activeController.abort(reason);
      await Promise.all([active, queued, preAborted, waiting]);
    }
    const result = await active;
    if (result.ok) throw new Error("Expected active cancellation");
    expect(result.error.kind).toBe("cancelled");
    expect(result.error.cancellation?.reason).toBe(reason);
    await expect(waiting).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "process",
        message: expect.stringContaining(
          "REA_GHIDRA_CANCEL_GRACE_MS is 100 ms (source launch environment",
        ),
      },
    });
    expect(launcher.requests).not.toContain("list_procedures");
    expect(launcher.requests).toContain("cancel");
    expect(await waitForExit(launcher.processes[0])).toBe(true);
    await expectRemoved(launcher.runtimeRoots[0]);
  },
);

it("preserves the observed protocol failure when cancellation interrupts request diagnostic drain", async () => {
  const controller = new AbortController();
  let abortScheduled = false;
  const logger = pino(
    {
      level: "warn",
      hooks: {
        logMethod(args, method) {
          const fields = args[0];
          if (
            typeof fields === "object" &&
            fields !== null &&
            "method" in fields &&
            fields.method === "list_procedures" &&
            !abortScheduled
          ) {
            abortScheduled = true;
            setImmediate(() => controller.abort(null));
          }
          method.apply(this, args);
        },
      },
    },
    { write: () => {} },
  );
  const launcher = new FixtureLauncher("old_oom_then_malformed");
  const client = clientFor(launcher, { logger });
  await expect(client.start()).resolves.toMatchObject({ ok: true });
  await expect(client.callTool("list_documents", {})).resolves.toMatchObject({
    ok: true,
  });
  const result = await client.callTool(
    "list_procedures",
    {},
    { signal: controller.signal },
  );
  expect(abortScheduled).toBe(true);
  if (result.ok) throw new Error("Expected protocol failure");
  expect(result.error.kind).toBe("protocol");
  expect(result.error.diagnostics).toMatchObject({
    failure_output: { complete: false },
  });
  expect(await waitForExit(launcher.processes[0])).toBe(true);
  await expectRemoved(launcher.runtimeRoots[0]);
});

it.each([null, "caller stopped", new Error("caller stopped")])(
  "retains the exact reason during startup endpoint polling %j",
  async (reason) => {
    const missingEndpoint = phaseArrival();
    const observe = GhidraTransport.observeGhidraEndpoint;
    const observed = vi
      .spyOn(GhidraTransport, "observeGhidraEndpoint")
      .mockImplementation(async (endpoint, options) => {
        const result = await observe(endpoint, options);
        if (result.ok && result.value === null) missingEndpoint.arrive();
        return result;
      });
    const launcher = new FixtureLauncher("silent");
    const client = clientFor(launcher, { startupTimeoutMs: 10_000 });
    const controller = new AbortController();
    const pending = client.start(controller.signal);
    try {
      await missingEndpoint.reached(pending, "missing startup endpoint");
    } finally {
      controller.abort(reason);
      try {
        await pending;
      } finally {
        observed.mockRestore();
      }
    }
    const result = await pending;
    if (result.ok) throw new Error("Expected startup cancellation");
    expect(result.error.kind).toBe("cancelled");
    expect(result.error.cancellation?.reason).toBe(reason);
    expect(await waitForExit(launcher.processes[0])).toBe(true);
    await expectRemoved(launcher.runtimeRoots[0]);
  },
);

it.each([
  ["malformed", "protocol"],
  ["import_identity_unavailable", "admission"],
] as const)(
  "preserves %s observed before the final startup caller cancels",
  async (mode, kind) => {
    const controller = new AbortController();
    let cancelled = false;
    const logger = pino(
      {
        level: "warn",
        hooks: {
          logMethod(args, method) {
            const fields = args[0];
            if (
              typeof fields === "object" &&
              fields !== null &&
              "method" in fields &&
              fields.method === "ping" &&
              !cancelled
            ) {
              cancelled = true;
              controller.abort(null);
            }
            method.apply(this, args);
          },
        },
      },
      { write: () => {} },
    );
    const launcher = new FixtureLauncher(mode);
    const client = clientFor(launcher, { logger });
    const result = await client.start(controller.signal);
    expect(cancelled).toBe(true);
    if (result.ok) throw new Error("Expected handshake protocol failure");
    expect(result.error.kind).toBe(kind);
    if (mode === "import_identity_unavailable")
      expect(result.error.cause).toMatchObject({ code: mode });
    expect(await waitForExit(launcher.processes[0])).toBe(true);
    await expectRemoved(launcher.runtimeRoots[0]);
  },
);

it("redacts the transport credential when refreshing startup diagnostics", async () => {
  let token = "";
  const client = clientFor({
    launch: async (session) => {
      token = session.token;
      return err(new GhidraLaunchError(`Launcher refused ${token}`));
    },
  });
  const result = await client.start();
  if (result.ok) throw new Error("Expected launcher refusal");
  expect(token.length).toBeGreaterThan(0);
  expect(result.error.message).toContain("[REDACTED]");
  expect(result.error.message).not.toContain(token);
  expect(JSON.stringify(result.error.diagnostics)).not.toContain(token);
});

it.each([
  { interruption: "caller abort", producer: "physical failure", kind: "start" },
  { interruption: "deadline", producer: "physical failure", kind: "start" },
  {
    interruption: "owner close",
    producer: "helper cancellation",
    kind: "process",
  },
  {
    interruption: "deadline",
    producer: "helper cancellation",
    kind: "timeout",
  },
  {
    interruption: "no client interruption",
    producer: "helper cancellation",
    kind: "cancelled",
    reason: null,
  },
  {
    interruption: "no client interruption",
    producer: "helper cancellation",
    kind: "cancelled",
    reason: "helper owner stopped",
  },
] as const)(
  "reports $kind for $producer returned after $interruption",
  async (row) => {
    const { interruption, producer, kind } = row;
    const controller = new AbortController();
    const launching = phaseArrival<AbortSignal>();
    const timeoutMs = interruption === "deadline" ? 50 : 10_000;
    const producerReason =
      "reason" in row ? row.reason : "helper owner stopped";
    const failure =
      producer === "physical failure"
        ? new GhidraLaunchError("controlled earlier launch failure", {
            cause: new Error("physical failure"),
          })
        : new GhidraLaunchError("producer helper cancelled", {
            primaryFailure: new AnalysisCancelledError("open_binary", {
              cause: producerReason,
            }),
          });
    const client = clientFor(
      {
        launch: async (_session, options) => {
          const signal = options?.signal;
          if (signal === undefined)
            throw new Error("Expected owned startup signal");
          launching.arrive(signal);
          if (interruption !== "no client interruption" && !signal.aborted)
            await new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
          return err(failure);
        },
      },
      { startupTimeoutMs: timeoutMs },
    );
    if (interruption === "deadline")
      vi.useFakeTimers({ toFake: ["performance"] });
    const pending = client.start(controller.signal);
    try {
      const signal = await launching.reached(
        pending,
        "launcher before finalization",
      );
      expect(signal.aborted).toBe(false);
      if (interruption === "deadline") vi.advanceTimersByTime(timeoutMs);
      else if (interruption !== "no client interruption")
        controller.abort(
          interruption === "owner close"
            ? OwnerCancellation.startupOwnerClosed
            : null,
        );

      const result = await pending;
      if (result.ok) throw new Error("Expected startup failure");
      expect(result.error.kind).toBe(kind);
      if (kind === "start") expect(result.error.cause).toBe(failure);
      if (kind === "process")
        expect(result.error.message).toContain(
          "Ghidra session closed during startup",
        );
      if (kind === "timeout") expect(result.error.timeoutMs).toBe(timeoutMs);
      if (kind === "cancelled")
        expect(result.error.cancellation?.reason).toBe(producerReason);
      else if (kind !== "start")
        expect(result.error.cancellation).toBeUndefined();
    } finally {
      controller.abort();
      try {
        await pending;
      } finally {
        if (interruption === "deadline") vi.useRealTimers();
      }
    }
  },
);

it.each(["search_procedures", "search_strings"] as const)(
  "%s retains native candidate rows for normal and ready-only dispatch",
  async (operation) => {
    const client = clientFor(new FixtureLauncher("unicode_search"));
    const query = {
      pattern: "source",
      mode: "literal",
      case_sensitive: false,
      document: null,
    };
    const expected = {
      ok: true,
      value: [
        { address: "0x1000", value: "ſource" },
        { address: "0x1001", value: "SOURCE" },
        { address: "0x1002", value: "İource" },
        { address: "0x1003", value: "unrelated" },
      ],
    };
    await expect(client.callTool(operation, query)).resolves.toEqual(expected);
    for (const pattern of ["ſOURCE", "Σ"])
      await expect(
        client.callToolIfReady(operation, { ...query, pattern }),
      ).resolves.toEqual(expected);
    await expect(
      client.callTool(operation, { ...query, mode: "regex" }),
    ).resolves.toEqual(expected);
    await expect(
      client.callToolIfReady(operation, { ...query, case_sensitive: true }),
    ).resolves.toEqual(expected);
  },
);

it("exports request-discoverable diagnostics after the runtime is removed", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-");
  const launcher = new FixtureLauncher("remote_error");
  const client = clientFor(launcher, { diagnosticsDir: root });
  const result = await client.callTool("list_procedures", {
    document: null,
    offset: 0,
    limit: 500,
  });
  if (result.ok) throw new Error("Expected remote lookup failure");
  expect(result.error.diagnostics.diagnostic_scope).toBe("request");
  expect(result.error.diagnostics).not.toHaveProperty("stdout");
  const path = result.error.diagnostics.diagnostics_export_path;
  if (typeof path !== "string")
    throw new Error("Missing diagnostic export path");
  await writeFile(
    join(launcher.runtimeRoots[0]!, "ghidra.log"),
    `log ${launcher.tokens[0]} end`,
  );
  expect((await client.close()).ok).toBe(true);
  await expect(access(launcher.runtimeRoots[0]!)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await readFile(join(path, "ghidra.log"), "utf8")).toBe(
    "log [REDACTED] end",
  );
  expect(await readFile(join(path, "stdout.log"), "utf8")).toContain(
    "Fixture launcher startup output",
  );
  const manifest = JSON.parse(
    await readFile(join(path, "manifest.json"), "utf8"),
  );
  expect(manifest.files.stdout).toEqual({ status: "complete" });
  expect(manifest.files.ghidra).toEqual({ status: "captured" });
  expect(manifest.files.script).toEqual({ status: "unavailable" });
  expect(manifest.log_source_completeness).toBe("unknown");
});

it("cancels startup during diagnostic allocation before launching Ghidra", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-cancel-");
  const launcher = new FixtureLauncher("remote_error");
  const client = clientFor(launcher, { diagnosticsDir: root });
  let entered!: () => void;
  let release!: () => void;
  const opening = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const continueOpen = new Promise<void>((resolve) => {
    release = resolve;
  });
  diagnosticCloseFault.pauseOutputOpen = async () => {
    entered();
    await continueOpen;
  };
  let started: ReturnType<typeof client.start> | undefined;
  try {
    const controller = new AbortController();
    started = client.start(controller.signal);
    await awaitAcknowledgement(opening, started, "diagnostic output open");
    controller.abort();
    release();
    const result = await started;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.kind).toBe("cancelled");
    expect(launcher.tokens).toHaveLength(0);
    expect((await client.close()).ok).toBe(true);
  } finally {
    release();
    await started?.catch(() => undefined);
    diagnosticCloseFault.pauseOutputOpen = undefined;
    await client.close();
  }
});

it("retains a diagnostic source handle when close fails and retries it", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-close-");
  const launcher = new FixtureLauncher("remote_error");
  const client = clientFor(launcher, { diagnosticsDir: root });
  onTestFinished(async () => {
    diagnosticCloseFault.failures = 0;
    await client.close();
    diagnosticCloseFault.path = "";
  });
  const result = await client.callTool("list_procedures", {
    document: null,
    offset: 0,
    limit: 500,
  });
  if (result.ok) throw new Error("Expected remote lookup failure");
  const log = join(launcher.runtimeRoots[0]!, "ghidra.log");
  await writeFile(log, "diagnostic log");
  diagnosticCloseFault.path = log;
  diagnosticCloseFault.failures = 2;
  diagnosticCloseFault.closed = false;
  const first = await client.close();
  expect(first.ok).toBe(false);
  if (first.ok) throw new Error("Expected incomplete cleanup");
  expect(first.error.cleanupIncomplete).toBe(true);
  expect(first.error.cleanupResources).toContain(
    `Ghidra diagnostic source log ${log}`,
  );
  expect(diagnosticCloseFault.closed).toBe(false);
  const retry = await client.close();
  expect(retry).toMatchObject({
    ok: false,
    error: { operation: "diagnostic_export", cleanupIncomplete: false },
  });
  expect(diagnosticCloseFault.closed).toBe(true);
  expect(first.error.cleanupIncomplete).toBe(false);
  await expect(client.close()).resolves.toEqual({ ok: true, value: null });
});

it("reports export failure after closing the process and removing the runtime", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-");
  const launcher = new FixtureLauncher("remote_error");
  const client = clientFor(launcher, { diagnosticsDir: root });
  const result = await client.callTool("list_procedures", {
    document: null,
    offset: 0,
    limit: 500,
  });
  if (result.ok) throw new Error("Expected remote lookup failure");
  const path = result.error.diagnostics.diagnostics_export_path;
  if (typeof path !== "string")
    throw new Error("Missing diagnostic export path");
  await writeFile(join(path, "manifest.json"), "occupied");
  const closed = await client.close();
  expect(closed).toMatchObject({
    ok: false,
    error: { _tag: "ProviderAdapterError", operation: "diagnostic_export" },
  });
  await expect(access(launcher.runtimeRoots[0]!)).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(launcher.processes[0]?.exitCode).not.toBeNull();
  expect(await readFile(join(path, "manifest.json"), "utf8")).toBe("occupied");
  await expect(access(join(path, "manifest.json.tmp"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect((await client.close()).ok).toBe(true);
});

it("exports log coordinates after a launch failure with completed rollback", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-rollback-");
  let runtime = "";
  const launcher: GhidraLauncher = {
    launch: async (session) => {
      runtime = session.runtimeRoot;
      const ghidraLogPath = join(runtime, "ghidra.log");
      const scriptLogPath = join(runtime, "script.log");
      await writeFile(ghidraLogPath, `before ${session.token} after`);
      await writeFile(scriptLogPath, "script output");
      return err(
        new GhidraLaunchError("launch failed", {
          logPaths: { ghidraLogPath, scriptLogPath },
        }),
      );
    },
  };
  const client = clientFor(launcher, { diagnosticsDir: root });
  const started = await client.start();
  if (started.ok) throw new Error("Expected launch failure");
  const path = started.error.diagnostics.diagnostics_export_path;
  if (typeof path !== "string")
    throw new Error("Missing diagnostic export path");
  expect(await readFile(join(path, "ghidra.log"), "utf8")).toBe(
    "before [REDACTED] after",
  );
  expect(await readFile(join(path, "script.log"), "utf8")).toBe(
    "script output",
  );
  await expect(access(runtime)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await client.close()).ok).toBe(true);
});

it("exports startup and termination streams from a completed launcher rollback", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-rollback-");
  const launcherRoot = await createTestTempDirectory("ghidra-launcher-");
  const controller = new AbortController();
  let sessionToken = "";
  let runtimeRoot = "";
  let launchResult: Awaited<ReturnType<GhidraLauncher["launch"]>> | undefined;
  const headless = new GhidraHeadlessLauncher({
    configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
    environment: process.env,
    platform: process.platform,
    analyzeHeadlessPath: join(
      launcherRoot,
      "support",
      process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless",
    ),
    javaHome: join(launcherRoot, "jdk"),
    bridgeScriptPath: join(launcherRoot, "ReaGhidraBridge.java"),
    javaLaunch: async () => ({
      command: process.execPath,
      arguments: ["-e", ""],
      environment: {},
    }),
    spawnProcess: async (spawnOptions) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        stdout,
        stderr,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      }) as EventEmitter &
        ProviderProcessHandle & {
          exitCode: number | null;
          signalCode: NodeJS.Signals | null;
        };
      stdout.write(`startup stdout ${sessionToken}\n`);
      stderr.write("startup stderr\n");
      const signal = spawnOptions.signal;
      const aborted =
        signal === undefined || signal.aborted
          ? Promise.resolve()
          : new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
      controller.abort("stop after spawn");
      await aborted;
      return {
        process: child,
        ownership: {
          runId: spawnOptions.runId,
          leaderPid: 4242,
          processGroupId: 4242,
          expectedParentPid: process.pid,
        },
        cleanup: async () => {
          stdout.write("termination stdout\n");
          stderr.write(`termination stderr ${sessionToken}\n`);
          await writeFile(
            join(runtimeRoot, "ghidra.log"),
            `ghidra ${sessionToken}`,
          );
          await writeFile(join(runtimeRoot, "script.log"), "script body");
          child.exitCode = 0;
          stdout.end();
          stderr.end();
          child.emit("exit", 0, null);
          child.emit("close", 0, null);
          return { cleaned: true, signaled: true };
        },
      };
    },
  });
  const launcher: GhidraLauncher = {
    launch: async (session, options) => {
      sessionToken = session.token;
      runtimeRoot = session.runtimeRoot;
      launchResult = await headless.launch(session, options);
      return launchResult;
    },
  };
  const client = clientFor(launcher, { diagnosticsDir: root });
  const started = await client.start(controller.signal);
  if (started.ok) throw new Error("Expected cancelled startup");
  expect(started.error.kind).toBe("cancelled");
  if (
    launchResult === undefined ||
    launchResult.ok ||
    !(launchResult.error instanceof GhidraLaunchError)
  )
    throw new Error("Expected launcher rollback error");
  expect(launchResult.error.partialLaunch).toBeUndefined();
  expect(launchResult.error.outputComplete).toBe(true);
  const exportPath = started.error.diagnostics.diagnostics_export_path;
  if (typeof exportPath !== "string")
    throw new Error("Missing diagnostic export path");
  expect(await readFile(join(exportPath, "stdout.log"), "utf8")).toBe(
    "startup stdout [REDACTED]\ntermination stdout\n",
  );
  expect(await readFile(join(exportPath, "stderr.log"), "utf8")).toBe(
    "startup stderr\ntermination stderr [REDACTED]\n",
  );
  expect(await readFile(join(exportPath, "ghidra.log"), "utf8")).toBe(
    "ghidra [REDACTED]",
  );
  expect(await readFile(join(exportPath, "script.log"), "utf8")).toBe(
    "script body",
  );
  const manifest = JSON.parse(
    await readFile(join(exportPath, "manifest.json"), "utf8"),
  );
  expect(manifest.files.stdout).toEqual({ status: "complete" });
  expect(manifest.files.stderr).toEqual({ status: "complete" });
  await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
  expect((await client.close()).ok).toBe(true);
});

it("marks rollback streams incomplete when a stream fails before ending", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-rollback-");
  const launcherRoot = await createTestTempDirectory("ghidra-launcher-");
  const controller = new AbortController();
  let launchResult: Awaited<ReturnType<GhidraLauncher["launch"]>> | undefined;
  const headless = new GhidraHeadlessLauncher({
    configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
    environment: process.env,
    platform: process.platform,
    analyzeHeadlessPath: join(
      launcherRoot,
      "support",
      process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless",
    ),
    javaHome: join(launcherRoot, "jdk"),
    bridgeScriptPath: join(launcherRoot, "ReaGhidraBridge.java"),
    javaLaunch: async () => ({
      command: process.execPath,
      arguments: ["-e", ""],
      environment: {},
    }),
    spawnProcess: async (spawnOptions) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 4243,
        stdout,
        stderr,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      }) as EventEmitter &
        ProviderProcessHandle & {
          exitCode: number | null;
        };
      stdout.write("before stream failure\n");
      const signal = spawnOptions.signal;
      const aborted =
        signal === undefined || signal.aborted
          ? Promise.resolve()
          : new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
      controller.abort("stop after spawn");
      await aborted;
      return {
        process: child,
        ownership: {
          runId: spawnOptions.runId,
          leaderPid: 4243,
          processGroupId: 4243,
          expectedParentPid: process.pid,
        },
        cleanup: async () => {
          const broken = new Promise<void>((resolve) =>
            stdout.once("close", () => resolve()),
          );
          stdout.destroy(new Error("broken pipe"));
          stderr.end();
          await broken;
          child.exitCode = 1;
          child.emit("exit", 1, null);
          child.emit("close", 1, null);
          return { cleaned: true, signaled: true };
        },
      };
    },
  });
  const launcher: GhidraLauncher = {
    launch: async (session, options) => {
      launchResult = await headless.launch(session, options);
      return launchResult;
    },
  };
  const client = clientFor(launcher, { diagnosticsDir: root });
  const started = await client.start(controller.signal);
  if (started.ok) throw new Error("Expected cancelled startup");
  expect(started.error.kind).toBe("cancelled");
  if (
    launchResult === undefined ||
    launchResult.ok ||
    !(launchResult.error instanceof GhidraLaunchError)
  )
    throw new Error("Expected launcher rollback error");
  expect(launchResult.error.partialLaunch).toBeUndefined();
  expect(launchResult.error.outputComplete).toBe(false);
  const exportPath = started.error.diagnostics.diagnostics_export_path;
  if (typeof exportPath !== "string")
    throw new Error("Missing diagnostic export path");
  expect(await readFile(join(exportPath, "stdout.log"), "utf8")).toContain(
    "before stream failure",
  );
  const manifest = JSON.parse(
    await readFile(join(exportPath, "manifest.json"), "utf8"),
  );
  expect(manifest.files.stdout).toEqual({ status: "incomplete" });
  expect(manifest.files.stderr).toEqual({ status: "incomplete" });
  expect((await client.close()).ok).toBe(true);
});

it("bounds rollback drain and destroys abandoned streams when close never arrives", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-rollback-");
  const launcherRoot = await createTestTempDirectory("ghidra-launcher-");
  const controller = new AbortController();
  let stdoutStream: PassThrough | undefined;
  let stderrStream: PassThrough | undefined;
  let launchResult: Awaited<ReturnType<GhidraLauncher["launch"]>> | undefined;
  const headless = new GhidraHeadlessLauncher({
    configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
    environment: process.env,
    platform: process.platform,
    analyzeHeadlessPath: join(
      launcherRoot,
      "support",
      process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless",
    ),
    javaHome: join(launcherRoot, "jdk"),
    bridgeScriptPath: join(launcherRoot, "ReaGhidraBridge.java"),
    javaLaunch: async () => ({
      command: process.execPath,
      arguments: ["-e", ""],
      environment: {},
    }),
    spawnProcess: async (spawnOptions) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      stdoutStream = stdout;
      stderrStream = stderr;
      const child = Object.assign(new EventEmitter(), {
        pid: 4244,
        stdout,
        stderr,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      }) as ProviderProcessHandle;
      stdout.write("before unclosed pipe\n");
      const signal = spawnOptions.signal;
      const aborted =
        signal === undefined || signal.aborted
          ? Promise.resolve()
          : new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
      controller.abort("stop after spawn");
      await aborted;
      return {
        process: child,
        ownership: {
          runId: spawnOptions.runId,
          leaderPid: 4244,
          processGroupId: 4244,
          expectedParentPid: process.pid,
        },
        cleanup: async () => ({ cleaned: true, signaled: true }),
      };
    },
  });
  const launcher: GhidraLauncher = {
    launch: async (session, options) => {
      launchResult = await headless.launch(session, options);
      return launchResult;
    },
  };
  const client = clientFor(launcher, { diagnosticsDir: root });
  const started = await client.start(controller.signal);
  if (started.ok) throw new Error("Expected cancelled startup");
  expect(started.error.kind).toBe("cancelled");
  if (
    launchResult === undefined ||
    launchResult.ok ||
    !(launchResult.error instanceof GhidraLaunchError)
  )
    throw new Error("Expected launcher rollback error");
  expect(launchResult.error.partialLaunch).toBeUndefined();
  expect(launchResult.error.outputComplete).toBe(false);
  expect(stdoutStream?.destroyed).toBe(true);
  expect(stderrStream?.destroyed).toBe(true);
  const exportPath = started.error.diagnostics.diagnostics_export_path;
  if (typeof exportPath !== "string")
    throw new Error("Missing diagnostic export path");
  expect(await readFile(join(exportPath, "stdout.log"), "utf8")).toContain(
    "before unclosed pipe",
  );
  const manifest = JSON.parse(
    await readFile(join(exportPath, "manifest.json"), "utf8"),
  );
  expect(manifest.files.stdout).toEqual({ status: "incomplete" });
  expect(manifest.files.stderr).toEqual({ status: "incomplete" });
  expect((await client.close()).ok).toBe(true);
});

it("preserves supervisor snapshot, exhaustion markers, and complete export across failed rollback handoff", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-rollback-");
  const launcherRoot = await createTestTempDirectory("ghidra-launcher-");
  const controller = new AbortController();
  let denyCleanup = true;
  let sessionToken = "";
  let launchResult: Awaited<ReturnType<GhidraLauncher["launch"]>> | undefined;
  const headless = new GhidraHeadlessLauncher({
    configurationDirectoryName: "ghidra_12.1.4_PUBLIC",
    environment: process.env,
    platform: process.platform,
    analyzeHeadlessPath: join(
      launcherRoot,
      "support",
      process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless",
    ),
    javaHome: join(launcherRoot, "jdk"),
    bridgeScriptPath: join(launcherRoot, "ReaGhidraBridge.java"),
    javaLaunch: async () => ({
      command: process.execPath,
      arguments: ["-e", ""],
      environment: {},
    }),
    spawnProcess: async (spawnOptions) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        pid: 4245,
        stdout,
        stderr,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        kill: () => true,
      }) as EventEmitter &
        ProviderProcessHandle & {
          exitCode: number | null;
        };
      stdout.write(`handoff stdout ${sessionToken}\n`);
      const signal = spawnOptions.signal;
      const aborted =
        signal === undefined || signal.aborted
          ? Promise.resolve()
          : new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true }),
            );
      controller.abort("stop after spawn");
      await aborted;
      return {
        process: child,
        ownership: {
          runId: spawnOptions.runId,
          leaderPid: 4245,
          processGroupId: 4245,
          expectedParentPid: process.pid,
        },
        cleanup: async () => {
          if (denyCleanup) {
            if (!stderr.writableEnded) {
              stderr.write("java.lang.OutOfMemoryError: Java heap space\n");
              child.exitCode = 1;
              stdout.end();
              stderr.end();
              child.emit("exit", 1, null);
              child.emit("close", 1, null);
            }
            return {
              cleaned: false,
              reason: "remaining descendant",
              failures: [],
              unverified: [],
            };
          }
          return { cleaned: true, signaled: false };
        },
      };
    },
  });
  const launcher: GhidraLauncher = {
    launch: async (session, options) => {
      sessionToken = session.token;
      launchResult = await headless.launch(session, options);
      return launchResult;
    },
  };
  const client = clientFor(launcher, { diagnosticsDir: root });
  const started = await client.start(controller.signal);
  if (started.ok) throw new Error("Expected failed rollback startup");
  if (
    launchResult === undefined ||
    launchResult.ok ||
    !(launchResult.error instanceof GhidraLaunchError)
  )
    throw new Error("Expected launcher rollback error");
  expect(launchResult.error.partialLaunch).toBeDefined();
  expect(started.error.cleanupFailure?.cleanupIncomplete).toBe(true);
  expect(started.error.diagnostics).toMatchObject({
    stop_requested: true,
    stdout: { text: "handoff stdout [REDACTED]\n" },
    stderr: { text: "java.lang.OutOfMemoryError: Java heap space\n" },
    failure_output: {
      observed_oome: [
        {
          stream: "stderr",
          line: "java.lang.OutOfMemoryError: Java heap space",
        },
      ],
    },
  });
  const exportPath = started.error.diagnostics.diagnostics_export_path;
  if (typeof exportPath !== "string")
    throw new Error("Missing diagnostic export path");
  denyCleanup = false;
  expect((await client.close()).ok).toBe(true);
  expect(await readFile(join(exportPath, "stdout.log"), "utf8")).toBe(
    "handoff stdout [REDACTED]\n",
  );
  expect(await readFile(join(exportPath, "stderr.log"), "utf8")).toBe(
    "java.lang.OutOfMemoryError: Java heap space\n",
  );
  const manifest = JSON.parse(
    await readFile(join(exportPath, "manifest.json"), "utf8"),
  );
  expect(manifest.files.stdout).toEqual({ status: "complete" });
  expect(manifest.files.stderr).toEqual({ status: "complete" });
});

it("returns the finalized export path after automatic startup failure cleanup", async () => {
  const root = await createTestTempDirectory("ghidra-diagnostics-");
  const { launcher } = preExitedProcessLauncher({
    output: "startup output",
    closeOutput: true,
  });
  const client = clientFor(launcher, { diagnosticsDir: root });
  const started = await client.start();
  if (started.ok) throw new Error("Expected startup failure");
  expect(started.error.kind).toBe("process");
  const path = started.error.diagnostics.diagnostics_export_path;
  if (typeof path !== "string")
    throw new Error("Missing diagnostic export path");
  expect(await readFile(join(path, "stdout.log"), "utf8")).toContain(
    "startup output",
  );
  const manifest = JSON.parse(
    await readFile(join(path, "manifest.json"), "utf8"),
  );
  expect(manifest.files.stdout.status).toBe("complete");
  const runtimeRoot = started.error.diagnostics.runtime_root;
  if (typeof runtimeRoot !== "string") throw new Error("Missing runtime root");
  await expect(access(runtimeRoot)).rejects.toMatchObject({ code: "ENOENT" });
});

describe("GhidraClient reply ceiling", () => {
  it("refuses an invalid reply seed but still shuts down under the admitted ceiling", async () => {
    let seedRefused = false;
    const refusal = new ConfigurationError(
      "invalid bridge.max_reply_bytes seed",
    );
    const replyCeiling: BridgeMaxReplyBytes = {
      get maximumBytes(): number {
        if (seedRefused) throw refusal;
        return 1024 * 1024;
      },
      source: "runtime",
    };
    const logs: string[] = [];
    const logger = pino(
      { level: "warn" },
      {
        write: (line) => {
          logs.push(line);
        },
      },
    );
    const launcher = new FixtureLauncher();
    const client = clientFor(launcher, {
      bridgeMaxReplyBytes: replyCeiling,
      logger,
    });
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    seedRefused = true;
    const result = await client.callTool("search_strings", {
      pattern: "refused",
    });
    if (result.ok) throw new Error("Expected a reply ceiling refusal");
    expect(result.error.kind).toBe("admission");
    expect(result.error.cause).toBe(refusal);

    await expect(client.close()).resolves.toEqual({ ok: true, value: null });
    expect(launcher.requests).not.toContain("search_strings");
    expect(launcher.requests).toContain("shutdown");
    expect(logs.join("")).not.toContain(
      "Ghidra bridge shutdown was not confirmed",
    );
  });

  it("refuses a reply above bridge.max_reply_bytes with a typed limit", async () => {
    const client = clientFor(new FixtureLauncher("oversized_result"), {
      bridgeMaxReplyBytes: { maximumBytes: 1024 * 1024, source: "setting" },
    });

    const result = await client.callTool("list_strings", { document: null });

    expect(result.ok ? undefined : result.error).toMatchObject({
      kind: "protocol",
      cause: {
        _tag: "AnalysisResourceConstraintError",
        resource: "transport",
        limit: {
          setting: "bridge.max_reply_bytes",
          effective_value: 1024 * 1024,
          source: "setting",
        },
      },
    });
  });
});

describe("GhidraClient operation progress heartbeats", () => {
  it("skips progress reports on fast calls and emits 5s heartbeats until completion or abort", async () => {
    const fastClient = clientFor(new FixtureLauncher());
    await expect(fastClient.start()).resolves.toMatchObject({ ok: true });
    const fastUpdates: ProgressUpdate[] = [];
    await expect(
      fastClient.callTool(
        "list_strings",
        {},
        {
          progress: {
            report: async (update) => {
              fastUpdates.push(update);
            },
          },
        },
      ),
    ).resolves.toMatchObject({ ok: true });
    expect(fastUpdates).toEqual([]);

    const launcher = new FixtureLauncher("hang_tools");
    const client = clientFor(launcher, { cancelGrace: UNANSWERED_GRACE });
    await expect(client.start()).resolves.toMatchObject({ ok: true });

    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const controller = new AbortController();
    const updates: ProgressUpdate[] = [];
    const pending = client.callTool(
      "analyze_function",
      { procedure: "0x1000" },
      {
        signal: controller.signal,
        progress: {
          report: async (update) => {
            updates.push(update);
            throw new Error("notification sink unavailable");
          },
        },
      },
    );

    await vi.advanceTimersByTimeAsync(4_999);
    expect(updates).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(updates).toEqual([
      expect.objectContaining({
        phase: "ghidra_operation",
        completed: 0,
        total: null,
        message: expect.stringContaining("Waiting for Ghidra analyze_function"),
      }),
    ]);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(updates).toHaveLength(2);

    controller.abort("caller stopped");
    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled" },
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(updates).toHaveLength(2);
  });
});

describe("GhidraClient active request interruption", () => {
  it.each([
    "interruptible_tools",
    "interruptible_tools_reply_success",
  ] as const)(
    "keeps the session and queued requests when the bridge answers the cancel (%s)",
    async (mode) => {
      const launcher = new FixtureLauncher(mode);
      const client = clientFor(launcher);
      await expect(client.start()).resolves.toMatchObject({ ok: true });
      const controller = new AbortController();
      const reason = new Error("caller stopped");
      const active = client.callTool(
        "procedure_pseudo_code",
        { document: null, procedure: "fixture_main" },
        { signal: controller.signal },
      );
      await waitFor(() =>
        expect(launcher.requests).toContain("procedure_pseudo_code"),
      );
      const queued = client.callTool("list_segments", {});
      controller.abort(reason);

      const result = await active;
      if (result.ok) throw new Error("Expected active cancellation");
      expect(result.error.kind).toBe("cancelled");
      expect(result.error.cancellation?.reason).toBe(reason);
      expect(result.error.cleanupFailure).toBeUndefined();
      await expect(queued).resolves.toMatchObject({ ok: true });
      await expect(client.callTool("list_segments", {})).resolves.toMatchObject(
        { ok: true },
      );
      expect(launcher.requests.filter((method) => method === "cancel")).toEqual(
        ["cancel"],
      );
      expect(launcher.processes).toHaveLength(1);
      expect(exited(launcher.processes[0])).toBe(false);
      expect(client.cancellationResets).toBe(0);
      expect(client.isReady()).toBe(true);
      await expect(client.close()).resolves.toEqual({ ok: true, value: null });
      expect(await waitForExit(launcher.processes[0])).toBe(true);
    },
  );

  it("closes the session without a cancel frame for an operation that is not interruptible", async () => {
    const launcher = new FixtureLauncher("hang_tools");
    const client = clientFor(launcher);
    await expect(client.start()).resolves.toMatchObject({ ok: true });
    const controller = new AbortController();
    const active = client.callTool(
      "set_address_name",
      { document: null, address: "0x1000", name: "renamed" },
      { signal: controller.signal },
    );
    await waitFor(() =>
      expect(launcher.requests).toContain("set_address_name"),
    );
    controller.abort("caller stopped");
    await expect(active).resolves.toMatchObject({
      ok: false,
      error: { kind: "cancelled" },
    });
    expect(client.cancellationResets).toBe(1);
    expect(launcher.requests).not.toContain("cancel");
    expect(await waitForExit(launcher.processes[0])).toBe(true);
    expect(client.isReady()).toBe(false);
  });
});
