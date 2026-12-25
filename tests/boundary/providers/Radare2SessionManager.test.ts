import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, win32 } from "node:path";
import { PassThrough, Writable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { ok, type Result } from "../../../src/domain/result.js";
import { AnalysisError } from "../../../src/domain/analysisErrorBase.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ProviderCleanupError } from "../../../src/domain/providerCleanupError.js";
import { Radare2SessionManager } from "../../../src/radare2/Radare2SessionManager.js";
import { DarwinProcessOwnershipInspectionError } from "../../../src/process/DarwinProcessRunTokenReader.js";
import { releaseOwnedCleanup } from "../../support/cleanupRelease.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { requirePermissionDenial } from "../../fixtures/permissionDenial.js";
import { waitFor } from "../../support/testWait.js";
import type {
  OwnedProviderProcessSpawnOptions,
  ProviderProcessHandle,
  SpawnedOwnedProviderProcess,
} from "../../../src/process/ProviderProcess.js";

interface InjectedControl {
  output(chunk: Buffer | string): void;
  stderr(chunk: Buffer | string): void;
  exit(code: number | null, signal?: NodeJS.Signals): void;
  close(): void;
}

const createInjectedProcess = (
  options: {
    readonly startup?: (control: InjectedControl) => void;
    readonly onWrite?: (text: string, control: InjectedControl) => void;
  } = {},
) => {
  const written: string[] = [];
  const createProcess = () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const handle = new EventEmitter() as EventEmitter &
      ProviderProcessHandle & {
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
      };
    const control: InjectedControl = {
      output: (chunk) => {
        stdout.write(chunk);
      },
      stderr: (chunk) => {
        stderr.write(chunk);
      },
      exit: (code, signal) => {
        handle.exitCode = code;
        handle.signalCode = signal ?? null;
        handle.emit("exit", code, signal);
      },
      close: () => {
        handle.emit("close", handle.exitCode, handle.signalCode);
      },
    };
    Object.assign(handle, {
      pid: 4242,
      stdout,
      stderr,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(() => {
        if (handle.exitCode !== null) return false;
        handle.exitCode = null;
        handle.signalCode = "SIGTERM";
        queueMicrotask(() => handle.emit("exit", null, "SIGTERM"));
        return true;
      }),
      stdin: new Writable({
        write: (chunk: Buffer, _encoding, callback) => {
          const text = chunk.toString("utf8");
          written.push(text);
          options.onWrite?.(text, control);
          callback();
        },
      }),
    });
    return { handle, control };
  };
  const first = createProcess();
  let issued = false;
  const cleanupInvocations: number[] = [];
  const spawnProcess = vi.fn(
    async (spawnOptions: OwnedProviderProcessSpawnOptions) => {
      const spawned = issued ? createProcess() : first;
      issued = true;
      options.startup?.(spawned.control);
      return {
        process: spawned.handle,
        ownership: {} as SpawnedOwnedProviderProcess["ownership"],
        cleanup: async () => {
          cleanupInvocations.push(spawned.handle.pid ?? 0);
          if (
            spawned.handle.exitCode === null &&
            spawned.handle.signalCode === null
          ) {
            spawned.handle.exitCode = 0;
            queueMicrotask(() => spawned.handle.emit("exit", 0, null));
          }
          return { cleaned: true as const, signaled: false } as const;
        },
      };
    },
  );
  return {
    spawnProcess,
    control: first.control,
    written,
    cleanupInvocations,
  };
};

const jsonResponder =
  (res: string, extra: Record<string, unknown> = {}) =>
  (text: string, control: InjectedControl): void => {
    const lines = text.split("\n").filter((line) => line.length > 0);
    for (const line of lines) {
      let parsed: { cmd?: unknown };
      try {
        parsed = JSON.parse(line) as { cmd?: unknown };
      } catch {
        continue;
      }
      if (typeof parsed.cmd !== "string") continue;
      control.output(
        `${JSON.stringify({ res, error: false, value: 0, code: 0, ...extra })}\0`,
      );
    }
  };

describe("Radare2SessionManager lifecycle", () => {
  it("starts a session after the first NUL frame and echoes the spawn profile", async () => {
    const directory = await createTestTempDirectory("rea-r2-start-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/selected/r2" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const result = await manager.start({ path: artifact });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.value.session_id).toEqual(expect.any(String));
      expect(spawnProcess).toHaveBeenCalledWith(
        expect.objectContaining({
          command: "/selected/r2",
          arguments: [
            "-N",
            "-q",
            "-e",
            "scr.color=0",
            "-e",
            "scr.utf8=0",
            "-0",
            artifact,
          ],
          stdin: "pipe",
        }),
      );
      control.exit(0);
    } finally {
      await manager.closeAll();
    }
  });

  it("refuses a start whose target no longer matches the admitted digest", async () => {
    const directory = await createTestTempDirectory("rea-r2-digest-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "admitted bytes");
    const admitted = createHash("sha256")
      .update("admitted bytes")
      .digest("hex");
    await writeFile(artifact, "replaced bytes");
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/selected/r2" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const refused = await manager.start({
        path: artifact,
        expectedSha256: admitted,
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.message).toContain("start_radare2_session");
      expect(refused.error.message).toContain(
        "no longer matches the admitted SHA-256",
      );
      expect(refused.error.message).toContain(artifact);
      expect(spawnProcess).not.toHaveBeenCalled();

      const current = createHash("sha256")
        .update("replaced bytes")
        .digest("hex");
      const started = await manager.start({
        path: artifact,
        expectedSha256: current,
      });
      expect(started.ok).toBe(true);
      control.exit(0);
    } finally {
      await manager.closeAll();
    }
  });

  it("refuses a start whose target it cannot re-read for digest verification", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/selected/r2" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const refused = await manager.start({
        path: join(
          await createTestTempDirectory("rea-r2-missing-"),
          "gone.bin",
        ),
        expectedSha256: "b".repeat(64),
      });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.message).toContain(
        "could not be re-read for digest verification",
      );
      expect(spawnProcess).not.toHaveBeenCalled();
    } finally {
      await manager.closeAll();
    }
  });

  it("starts a digest-verified session from a re-verified private copy", async () => {
    const directory = await createTestTempDirectory("rea-r2-copy-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "admitted bytes");
    const admitted = createHash("sha256")
      .update("admitted bytes")
      .digest("hex");
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
      onWrite: jsonResponder("echoed"),
    });
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/selected/r2" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const started = await manager.start({
        path: artifact,
        expectedSha256: admitted,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const spawnOptions = spawnProcess.mock.calls[0]?.[0];
      expect(spawnOptions).toBeDefined();
      if (!spawnOptions) return;
      const launchIndex = spawnOptions.arguments.indexOf("-0");
      const launchPath = spawnOptions.arguments[launchIndex + 1];
      expect(launchPath).not.toBe(artifact);
      expect(launchPath).toContain("rea-r2-target-");
      if (launchPath === undefined) return;
      expect(launchPath.endsWith("fixture.bin")).toBe(true);
      expect(await readFile(launchPath, "utf8")).toBe("admitted bytes");

      const command = await manager.execute(started.value.session_id, "px");
      expect(command.ok).toBe(true);
      if (command.ok) expect(command.value.result.output).toBe("echoed");
      control.exit(0);
      const closed = await manager.close(started.value.session_id);
      expect(closed.ok).toBe(true);
      await expect(stat(launchPath)).rejects.toThrow("ENOENT");
      await expect(stat(artifact)).resolves.toBeDefined();
    } finally {
      await manager.closeAll();
    }
  });

  it("keeps both debuggee standard streams off the r2pipe2 pipes", async () => {
    const directory = await createTestTempDirectory("rea-r2-debug-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      { REA_R2_DEBUG_PROBE: 'a"b\nc\\d' },
      { spawnProcess, platform: "linux", debug: true },
    );
    let profileDirectory: string | undefined;

    try {
      const started = await manager.start({ path: artifact });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const options = (
        spawnProcess.mock.calls[0] as [{ arguments?: string[] }] | undefined
      )?.[0];
      const args = options?.arguments ?? [];
      const profileIndex = args.indexOf("-r");
      expect(profileIndex).toBeGreaterThanOrEqual(0);
      const profilePath = args[profileIndex + 1] ?? "";
      const stagedDirectory = dirname(profilePath);
      profileDirectory = stagedDirectory;
      expect(args).toEqual([
        "-N",
        "-q",
        "-e",
        "scr.color=0",
        "-e",
        "scr.utf8=0",
        "-e",
        "dbg.exitkills=true",
        "-r",
        profilePath,
        "-d",
        "-0",
        artifact,
      ]);
      const profileText = await readFile(profilePath, "utf8");
      expect(profileText.split("\n")).toEqual([
        "stdout=/dev/null",
        "stdin=/dev/null",
      ]);
      expect(profileText).not.toContain("REA_R2_DEBUG_PROBE");
      expect(profileText).not.toContain("REA_PROCESS_RUN_ID");
      if (process.platform !== "win32")
        expect((await stat(profilePath)).mode & 0o077).toBe(0);
      control.exit(0);
      await manager.closeAll();
      await expect(stat(stagedDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await manager.closeAll();
      const leftover = profileDirectory;
      if (leftover !== undefined)
        await rm(leftover, { recursive: true, force: true }).catch(
          () => undefined,
        );
    }
  });

  it("opens the caller-selected path without rewriting symlink-relative parents", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );
    const selected = "/work/link/../sample";
    const expected =
      process.platform === "win32" ? win32.resolve(selected) : selected;

    const started = await manager.start({ path: selected });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(spawnProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        arguments: [
          "-N",
          "-q",
          "-e",
          "scr.color=0",
          "-e",
          "scr.utf8=0",
          "-0",
          expected,
        ],
      }),
    );
    expect(manager.status(started.value.session_id)?.resolved_path).toBe(
      expected,
    );
    await manager.closeAll();
  });

  it("executes a command over the r2pipe2 protocol and maps the reply", async () => {
    const directory = await createTestTempDirectory("rea-r2-exec-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: jsonResponder('{"functions":[]}'),
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const executed = await manager.execute(started.value.session_id, "aflj");
      expect(executed.ok).toBe(true);
      if (!executed.ok) return;
      expect(executed.value.result.command).toBe("aflj");
      expect(executed.value.result.output).toBe('{"functions":[]}');
      expect(executed.value.result.command_error).toBe(false);
      expect(executed.value.result.command_code).toBe(0);
      expect(executed.value.result.command_logs).toEqual([]);
      expect(executed.value.result.completion_status).toBe("complete");
      expect(executed.value.evidence.provider.id).toBe("radare2.session");
    } finally {
      await manager.closeAll();
    }
  });

  it("preserves plugin failure logs from an error-free reply", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: jsonResponder("", {
        logs: [
          {
            type: "WARN",
            origin: "r2ghidra",
            message: "Ghidra Decompiler Error: No function at this offset",
          },
        ],
      }),
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(
      started.value.session_id,
      "pdg @ main",
    );
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.value.result.output).toBe("");
    expect(executed.value.result.command_error).toBe(false);
    expect(executed.value.result.command_logs).toEqual([
      {
        type: "WARN",
        origin: "r2ghidra",
        message: "Ghidra Decompiler Error: No function at this offset",
      },
    ]);
  });
});

describe("Radare2SessionManager cancellation", () => {
  it("stops and retires the session when a dispatched command is cancelled", async () => {
    const { spawnProcess, written } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const controller = new AbortController();

    const executed = manager.execute(
      started.value.session_id,
      "aaa",
      controller.signal,
    );
    await waitFor(() =>
      expect(written.some((line) => line.includes("aaa"))).toBe(true),
    );
    controller.abort();
    const result = await executed;

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(written.at(-1)).toBe("q\n");
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });

  it("keeps the running command's capture state when a queued command is cancelled", async () => {
    let ownerControl: InjectedControl | undefined;
    const { spawnProcess, written } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        ownerControl = commandControl;
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;

    const owner = manager.execute(started.value.session_id, "aaa");
    await waitFor(() =>
      expect(written.some((line) => line.includes("aaa"))).toBe(true),
    );
    const controller = new AbortController();
    const queued = manager.execute(
      started.value.session_id,
      "aflj",
      controller.signal,
    );
    controller.abort();
    const cancelled = await queued;
    ownerControl?.output("a".repeat(16 * 1024 * 1024 + 1));
    const result = await owner;

    expect(cancelled.ok).toBe(false);
    if (!cancelled.ok)
      expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.result.output_truncated).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("holds cancelled queued commands against the queue cap until their predecessor settles", async () => {
    let ownerControl: InjectedControl | undefined;
    const { spawnProcess, written } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        ownerControl = commandControl;
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const owner = manager.execute(started.value.session_id, "aaa");
    await waitFor(() =>
      expect(written.some((line) => line.includes("aaa"))).toBe(true),
    );

    for (let index = 0; index < 15; index += 1) {
      const controller = new AbortController();
      const queued = manager.execute(
        started.value.session_id,
        "aflj",
        controller.signal,
      );
      controller.abort();
      const cancelled = await queued;
      expect(cancelled.ok).toBe(false);
      if (!cancelled.ok)
        expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    }
    const overflow = await manager.execute(started.value.session_id, "aflj");

    expect(overflow.ok).toBe(false);
    if (!overflow.ok)
      expect(overflow.error._tag).toBe("AnalysisResourceConstraintError");
    ownerControl?.output(
      `${JSON.stringify({ res: "[]", error: false, value: 0, code: 0 })}\0`,
    );
    const ownerResult = await owner;
    expect(ownerResult.ok).toBe(true);
    await manager.closeAll();
  });
});

describe("Radare2SessionManager command handling", () => {
  it("rejects multiline commands before writing to stdin", async () => {
    const directory = await createTestTempDirectory("rea-r2-lines-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess, written } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const executed = await manager.execute(
        started.value.session_id,
        "aflj\nq",
      );
      expect(executed.ok).toBe(false);
      if (!executed.ok) expect(executed.error._tag).toBe("AnalysisInputError");
      expect(written).toEqual([]);
    } finally {
      await manager.closeAll();
    }
  });

  const requestLine = (command: string): string =>
    `${JSON.stringify({ cmd: command })}\n`;
  const echoOfLength = (bytes: number): string =>
    `?e ${"a".repeat(bytes - Buffer.byteLength(requestLine("?e ")))}`;

  it("refuses a request line beyond radare2's prompt buffer before writing, and keeps the session", async () => {
    const directory = await createTestTempDirectory("rea-r2-lines-long-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess, written } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: jsonResponder("ok"),
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const { session_id } = started.value;

      const longest = echoOfLength(4094);
      const refused = await manager.execute(session_id, `${longest}a`);
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error._tag).toBe("AnalysisResourceConstraintError");
      expect(refused.error).toMatchObject({
        resource: "transport",
        requestSent: false,
        retryable: false,
        reportedLimits: null,
        fixedAllowance: {
          name: "The radare2 request line allowance",
          limit: 4094,
          unit: "bytes",
        },
        diagnostics: {
          boundary: "provider-transport",
          max_request_line_bytes: 4094,
          request_bytes: 4095,
        },
      });
      const projected = projectAnalysisError(refused.error);
      expect(JSON.stringify(projected)).toContain("split the work");
      expect(written).toEqual([]);

      const accepted = await manager.execute(session_id, longest);
      expect(accepted.ok).toBe(true);
      expect(written).toEqual([requestLine(longest)]);
      expect(Buffer.byteLength(written[0] ?? "", "utf8")).toBe(4094);
    } finally {
      await manager.closeAll();
    }
  });

  it("measures a request line in UTF-8 bytes after JSON escaping", async () => {
    const directory = await createTestTempDirectory("rea-r2-lines-bytes-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess, written } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: jsonResponder("ok"),
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const { session_id } = started.value;
      const twoByte = `?e ${"é".repeat(2040)}`;
      expect(twoByte.length).toBeLessThan(4094);
      expect(Buffer.byteLength(requestLine(twoByte), "utf8")).toBe(4094);
      expect((await manager.execute(session_id, twoByte)).ok).toBe(true);
      const escaped = `?e ${'"'.repeat(2041)}`;
      expect(Buffer.byteLength(requestLine(escaped), "utf8")).toBe(4096);
      const refused = await manager.execute(session_id, escaped);
      expect(refused.ok).toBe(false);
      if (!refused.ok)
        expect(refused.error).toMatchObject({
          requestSent: false,
          diagnostics: { request_bytes: 4096 },
        });
      expect(written).toEqual([requestLine(twoByte)]);
    } finally {
      await manager.closeAll();
    }
  });

  it("times out a command whose reply never arrives and stops the session", async () => {
    const directory = await createTestTempDirectory("rea-r2-timeout-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
      onWrite: () => {},
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 50 },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const executed = await manager.execute(started.value.session_id, "aaa");
      expect(executed.ok).toBe(false);
      if (!executed.ok) {
        expect(executed.error._tag).toBe("AnalysisTimeoutError");
        expect(
          JSON.stringify(executed.error.partialObservation ?? {}),
        ).toContain('"radare2.session"');
      }
      expect(manager.status(started.value.session_id)).toBeUndefined();
    } finally {
      await manager.closeAll();
    }
  });

  it("uses radare2_command's per-call deadline and reports its limit facts", async () => {
    const directory = await createTestTempDirectory("rea-r2-request-timeout-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
      onWrite: () => {},
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const executed = await manager.execute(
        started.value.session_id,
        "aaa",
        undefined,
        { commandTimeoutMs: 50 },
      );
      expect(executed.ok).toBe(false);
      if (executed.ok) return;
      expect(projectAnalysisError(executed.error)).toMatchObject({
        code: "provider_timeout",
        details: {
          timeout_ms: 50,
          limit: {
            setting: "debugger.command_deadline_ms",
            effective_value: 50,
            source: "request",
            update_mode: "parameter",
            unit: "ms",
          },
          diagnostics: {
            setting: "REA_DEBUGGER_COMMAND_DEADLINE_MS",
            analysis_setting: "debugger.command_deadline_ms",
            effective_value: 50,
            source: "request",
            update_mode: "runtime",
          },
        },
      });
    } finally {
      await manager.closeAll();
    }
  });

  it("fails a queued command whose per-call deadline expires while waiting", async () => {
    const directory = await createTestTempDirectory("rea-r2-queue-deadline-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    let firstReply: InjectedControl | undefined;
    let replied = false;
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
      onWrite: (text, onWriteControl) => {
        if (replied) return;
        replied = true;
        firstReply = onWriteControl;
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const running = manager.execute(started.value.session_id, "aaa");
      const queued = await manager.execute(
        started.value.session_id,
        "px",
        undefined,
        { commandTimeoutMs: 80 },
      );
      expect(queued.ok).toBe(false);
      if (queued.ok) return;
      expect(projectAnalysisError(queued.error)).toMatchObject({
        code: "provider_timeout",
        details: { timeout_ms: 80 },
      });
      expect(manager.status(started.value.session_id)).toBeDefined();
      firstReply?.output(
        `${JSON.stringify({ res: "echoed", error: false, value: 0, code: 0 })}\0`,
      );
      const settled = await running;
      expect(settled.ok).toBe(true);
      if (settled.ok) expect(settled.value.result.output).toBe("echoed");
    } finally {
      await manager.closeAll();
    }
  });

  it("uses the request deadline even when the launch seed is malformed", async () => {
    const directory = await createTestTempDirectory("rea-r2-request-seed-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
      onWrite: () => {},
    });
    const manager = new Radare2SessionManager(
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "abc" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const executed = await manager.execute(
        started.value.session_id,
        "aaa",
        undefined,
        { commandTimeoutMs: 50 },
      );
      expect(executed.ok).toBe(false);
      if (executed.ok) return;
      expect(projectAnalysisError(executed.error)).toMatchObject({
        code: "provider_timeout",
        details: {
          timeout_ms: 50,
          limit: expect.objectContaining({
            setting: "debugger.command_deadline_ms",
            effective_value: 50,
            source: "request",
          }),
        },
      });
    } finally {
      await manager.closeAll();
    }
  });

  it("uses the debugger command deadline setting for session commands", async () => {
    const directory = await createTestTempDirectory("rea-r2-setting-timeout-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
      onWrite: () => {},
    });
    const manager = new Radare2SessionManager(
      { REA_DEBUGGER_COMMAND_DEADLINE_MS: "50" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const started = await manager.start({ path: artifact });
      if (!started.ok) throw started.error;
      const executed = await manager.execute(started.value.session_id, "aaa");
      expect(executed.ok).toBe(false);
      if (executed.ok) return;
      expect(projectAnalysisError(executed.error)).toMatchObject({
        code: "provider_timeout",
        details: {
          timeout_ms: 50,
          limit: {
            setting: "debugger.command_deadline_ms",
            effective_value: 50,
            source: "setting",
            update_mode: "runtime",
            unit: "ms",
          },
          diagnostics: {
            setting: "REA_DEBUGGER_COMMAND_DEADLINE_MS",
            analysis_setting: "debugger.command_deadline_ms",
            effective_value: 50,
            source: "setting",
            update_mode: "runtime",
          },
        },
      });
    } finally {
      await manager.closeAll();
    }
  });

  it("rejects the ninth concurrent session with a capacity error", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );
    const started = [];
    for (let index = 0; index < 8; index += 1)
      started.push(await manager.start({ path: `/tmp/f${index}` }));
    expect(started.every((result) => result.ok)).toBe(true);
    const ninth = await manager.start({ path: "/tmp/f8" });
    expect(ninth.ok).toBe(false);
    if (!ninth.ok)
      expect(ninth.error._tag).toBe("AnalysisResourceConstraintError");
  });

  it("surfaces bounded session stderr in status diagnostics", async () => {
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    control.stderr("WARN: ABI mismatch from plugin\n");
    const status = manager.status(started.value.session_id);
    expect(status?.recent_stderr).toContain("WARN: ABI mismatch");
    control.stderr("x".repeat(64 * 1024));
    control.stderr("latest plugin failure\n");
    const latest = manager.status(started.value.session_id);
    expect(latest?.recent_stderr).toContain("latest plugin failure");
    expect(latest?.recent_stderr.startsWith("…")).toBe(true);
    control.exit(0);
    await manager.close(started.value.session_id);
  });

  it("closes a session and removes it from the manager", async () => {
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    control.exit(0);
    const closed = await manager.close(started.value.session_id);
    expect(closed.ok).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });

  it("names the closed session in a staged-directory cleanup failure", async (context) => {
    await requirePermissionDenial(context, "directory-write");
    const directory = await createTestTempDirectory("rea-r2-staged-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\u0000");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", debug: true },
    );
    const started = await manager.start({ path: artifact });
    if (!started.ok) throw started.error;
    const sessionId = started.value.session_id;
    const options = (
      spawnProcess.mock.calls[0] as [{ arguments?: string[] }] | undefined
    )?.[0];
    const args = options?.arguments ?? [];
    const profileIndex = args.indexOf("-r");
    const stagedDirectory = dirname(args[profileIndex + 1] ?? "");
    try {
      await chmod(stagedDirectory, 0o500);
      const failed = await manager.close(sessionId);
      if (failed.ok)
        throw new Error("the read-only staged directory must fail");
      expect(failed.error.cleanupIncomplete).toBe(true);
      expect(failed.error.cleanup?.resources).toEqual([
        sessionId,
        stagedDirectory,
      ]);
      await chmod(stagedDirectory, 0o700);
      const retried = await manager.close(sessionId);
      expect(retried.ok).toBe(true);
      expect(failed.error.cleanupIncomplete).toBe(false);
      await expect(stat(stagedDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await chmod(stagedDirectory, 0o700).catch(() => undefined);
      await rm(stagedDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      await manager.closeAll();
    }
  });

  it("stops a session through the launch's owned cleanup capability", async () => {
    const { spawnProcess, cleanupInvocations } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux" },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const closed = await manager.close(started.value.session_id);
    expect(closed.ok).toBe(true);
    expect(cleanupInvocations.length).toBeGreaterThan(0);
  });
});

describe("Radare2SessionManager cleanup retention", () => {
  it("retains a session whose stop cannot be verified and frees it on retry", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    let stopOutcome:
      | { status: "incomplete"; reason: string }
      | { status: "verified-cleanup" } = {
      status: "incomplete",
      reason: "injected uncertainty",
    };
    const manager = new Radare2SessionManager(
      {},
      {
        spawnProcess,
        platform: "linux",
        stopProcess: async () => stopOutcome,
      },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const failed = await manager.close(started.value.session_id);
    if (failed.ok) throw new Error("the injected stop must fail");
    expect(failed.error.cleanupIncomplete).toBe(true);
    expect(manager.status(started.value.session_id)).toBeDefined();
    stopOutcome = { status: "verified-cleanup" };
    const retried = await manager.retryCleanupFailures();
    expect(retried.ok).toBe(true);
    expect(failed.error.cleanupIncomplete).toBe(false);
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });

  it("retains the protocol-stop cleanup failure for the generic retry", async () => {
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    let stopOutcome:
      | { status: "incomplete"; reason: string }
      | { status: "verified-cleanup" } = {
      status: "incomplete",
      reason: "injected uncertainty",
    };
    const stopProcess = vi.fn(async () => stopOutcome);
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", stopProcess },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    control.output(`${"a".repeat(4 * 1024 * 1024 + 1)}\0`);
    await waitFor(() => expect(stopProcess).toHaveBeenCalled());
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.status(started.value.session_id)).toBeDefined();

    stopOutcome = { status: "verified-cleanup" };
    const retried = await manager.retryCleanupFailures();
    expect(retried.ok).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });

  it("keeps the typed staged-directory cleanup failure through closeAll", async (context) => {
    await requirePermissionDenial(context, "directory-write");
    const directory = await createTestTempDirectory("rea-r2-staged-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\u0000");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", debug: true },
    );
    const started = await manager.start({ path: artifact });
    if (!started.ok) throw started.error;
    const options = (
      spawnProcess.mock.calls[0] as [{ arguments?: string[] }] | undefined
    )?.[0];
    const args = options?.arguments ?? [];
    const profileIndex = args.indexOf("-r");
    const stagedDirectory = dirname(args[profileIndex + 1] ?? "");
    try {
      await chmod(stagedDirectory, 0o500);
      const rejection = await manager
        .closeAll()
        .catch((cause: unknown) => cause);
      expect(rejection).toBeInstanceOf(AggregateError);
      const failure = (rejection as AggregateError).errors.find(
        (one): one is AnalysisError => one instanceof AnalysisError,
      );
      if (failure === undefined)
        throw new Error("expected the staged cleanup failure to stay typed");
      expect(failure.cleanupIncomplete).toBe(true);
      expect(failure.cleanupResources).toContain(stagedDirectory);
      await chmod(stagedDirectory, 0o700);
      const retried = await manager.retryCleanupFailures();
      expect(retried.ok).toBe(true);
      await expect(stat(stagedDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await chmod(stagedDirectory, 0o700).catch(() => undefined);
      await rm(stagedDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      await manager.closeAll().catch(() => undefined);
    }
  });

  it("keeps the typed staged-directory failure on a command timeout whose stop verified", async (context) => {
    await requirePermissionDenial(context, "directory-write");
    const directory = await createTestTempDirectory("rea-r2-staged-timeout-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const { spawnProcess } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\u0000");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", debug: true, frameTimeoutMs: 40 },
    );
    const started = await manager.start({ path: artifact });
    if (!started.ok) throw started.error;
    const options = (
      spawnProcess.mock.calls[0] as [{ arguments?: string[] }] | undefined
    )?.[0];
    const args = options?.arguments ?? [];
    const profileIndex = args.indexOf("-r");
    const stagedDirectory = dirname(args[profileIndex + 1] ?? "");
    try {
      await chmod(stagedDirectory, 0o500);
      const failed = await manager.execute(
        started.value.session_id,
        "ij",
        undefined,
        { commandTimeoutMs: 40 },
      );
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.error.cleanupIncomplete).toBe(true);
        expect(failed.error.cleanup?.resources).toContain(stagedDirectory);
        const aggregate =
          failed.error.cause instanceof AggregateError
            ? failed.error.cause
            : undefined;
        const timeout =
          aggregate !== undefined
            ? aggregate.errors.find(
                (one): one is AnalysisError =>
                  one instanceof AnalysisError &&
                  one._tag === "AnalysisTimeoutError",
              )
            : undefined;
        expect(timeout).toBeDefined();
      }
      await chmod(stagedDirectory, 0o700);
      const retried = await manager.retryCleanupFailures();
      expect(retried.ok).toBe(true);
      await expect(stat(stagedDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(failed.ok ? undefined : failed.error.cleanupIncomplete).toBe(
        false,
      );
    } finally {
      await chmod(stagedDirectory, 0o700).catch(() => undefined);
      await rm(stagedDirectory, { recursive: true, force: true }).catch(
        () => undefined,
      );
      await manager.closeAll().catch(() => undefined);
    }
  });
});

describe("Radare2SessionManager r2pipe2 protocol failures", () => {
  it("retires a session whose oversized reply stopped it", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output(`${"a".repeat(16 * 1024 * 1024 + 1)}\0`),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(
      started.value.session_id,
      "p8 100000000",
    );
    expect(executed.ok).toBe(true);
    if (executed.ok) expect(executed.value.result.output_truncated).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("keeps the bounded prefix when an oversized reply carries trailing bytes", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output(
            `${"a".repeat(16 * 1024 * 1024 + 1)}\0${JSON.stringify({ res: "second", error: false, value: 0, code: 0 })}\0`,
          ),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(
      started.value.session_id,
      "p8 100000000",
    );
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.value.result.output_truncated).toBe(true);
    expect(executed.value.result.completion_status).toBe("unknown");
    expect(executed.value.result.output).toHaveLength(16 * 1024 * 1024);
    expect(executed.value.result.output).toMatch(/^a+$/u);
    expect(executed.value.result.output).not.toContain("second");
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("reports a cancellation that arrives while the oversized reply retires its session", async () => {
    const controller = new AbortController();
    const abortReason = new Error("caller stopped");
    let releaseStop!: () => void;
    let markStopStarted!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stopStarted = new Promise<void>((resolve) => {
      markStopStarted = resolve;
    });
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output(`${"a".repeat(16 * 1024 * 1024 + 1)}\0`),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      {
        spawnProcess,
        platform: "linux",
        frameTimeoutMs: 5_000,
        stopProcess: async () => {
          markStopStarted();
          await stopGate;
          return { status: "verified-cleanup" };
        },
      },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const pending = manager.execute(
      started.value.session_id,
      "p8 100000000",
      controller.signal,
    );
    await stopStarted;
    controller.abort(abortReason);
    releaseStop();
    const executed = await pending;
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error._tag).toBe("AnalysisCancelledError");
      expect(executed.error.cause).toBe(abortReason);
      expect(executed.error.partialObservation).toBeDefined();
    }
    await manager.closeAll();
  });

  it("treats a reply whose error flag is not boolean as a protocol failure", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output(
            `${JSON.stringify({ res: "partial", error: "failed", code: 0 })}\0`,
          ),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "aflj");
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error._tag).toBe("AnalysisCapabilityUnavailableError");
      expect(JSON.stringify(executed.error.partialObservation)).toContain(
        "partial",
      );
    }
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("delivers the bounded frame without waiting for a delimiter that never arrives", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output("a".repeat(16 * 1024 * 1024 + 1)),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(
      started.value.session_id,
      "p8 100000000",
    );
    expect(executed.ok).toBe(true);
    if (executed.ok) expect(executed.value.result.output_truncated).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("retires a session whose process exits during a command", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        commandControl.exit(1);
        commandControl.close();
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "aflj");
    expect(executed.ok).toBe(false);
    if (!executed.ok)
      expect(executed.error._tag).toBe("AnalysisCapabilityUnavailableError");
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("marks captured output as truncated when the process exits past the capture bound", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        setImmediate(() => {
          commandControl.output("x".repeat(5_000));
          commandControl.exit(1);
          commandControl.close();
          commandControl.close();
        });
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "aflj");
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error.capturedOutput?.truncated).toBe(true);
      expect(executed.error.capturedOutput?.stdout).toHaveLength(4_096);
    }
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("keeps a trailing invalid byte that no size cut removed", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        setImmediate(() => {
          commandControl.output(Buffer.from([0x61, 0xff]));
          commandControl.exit(1);
          commandControl.close();
          commandControl.close();
        });
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "aflj");
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error.capturedOutput?.truncated).toBe(false);
      expect(executed.error.capturedOutput?.stdout).toBe("a\uFFFD");
      expect(executed.error.partialObservation).toMatchObject({
        raw_result: {
          output: "a\uFFFD",
          output_truncated: false,
          output_invalid_utf8: true,
        },
        normalized_result: {
          output_truncated: false,
          completion_status: "unknown",
        },
      });
    }
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("stops the session when a r2pipe2 reply is not JSON", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        commandControl.output("not json\0");
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "aflj");
    expect(executed.ok).toBe(false);
    if (!executed.ok)
      expect(executed.error._tag).toBe("AnalysisCapabilityUnavailableError");
    expect(manager.status(started.value.session_id)).toBeUndefined();
    await manager.closeAll();
  });

  it("does not say a session stopped when its stop could not be confirmed", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        commandControl.output("not json\0");
      },
    });
    let stopOutcome:
      | { status: "incomplete"; reason: string }
      | { status: "verified-cleanup" } = {
      status: "incomplete",
      reason: "injected uncertainty",
    };
    const manager = new Radare2SessionManager(
      {},
      {
        spawnProcess,
        platform: "linux",
        frameTimeoutMs: 5_000,
        stopProcess: async () => stopOutcome,
      },
    );

    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;
    const executed = await manager.execute(started.value.session_id, "aflj");
    expect(executed.ok).toBe(false);
    if (!executed.ok) {
      expect(executed.error.cleanupIncomplete).toBe(true);
      const notes = JSON.stringify(executed.error.partialObservation);
      expect(notes).toContain(
        "was to be stopped because the protocol no longer holds, but its stop could not be confirmed",
      );
      expect(notes).not.toContain("session was stopped because");
    }
    expect(manager.status(started.value.session_id)).toBeDefined();

    stopOutcome = { status: "verified-cleanup" };
    expect((await manager.retryCleanupFailures()).ok).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });
});

describe("Radare2SessionManager error replies", () => {
  it("keeps the session when a reply fails before producing output", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output(
            `${JSON.stringify({
              error: true,
              value: 0,
              code: 0,
              logs: [
                {
                  type: "ERROR",
                  origin: "r_core_cmd_subst_i",
                  message: "Invalid tmpseek address 'sym._nope'",
                },
              ],
            })}\0`,
          ),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;

    const executed = await manager.execute(
      started.value.session_id,
      "pdg @ sym._nope",
    );

    expect(executed.ok).toBe(true);
    if (executed.ok) {
      expect(executed.value.result.command_error).toBe(true);
      expect(executed.value.result.output).toBe("");
      expect(executed.value.result.command_logs[0]?.message).toContain(
        "Invalid tmpseek address",
      );
    }
    expect(manager.status(started.value.session_id)).toMatchObject({
      state: "ready",
    });
    await manager.closeAll();
  });
});

describe("Radare2SessionManager shutdown", () => {
  it("rejects a shutdown that cannot verify its stop and frees the session on retry", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    let stopOutcome:
      | { status: "incomplete"; reason: string }
      | { status: "verified-cleanup" } = {
      status: "incomplete",
      reason: "injected uncertainty",
    };
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", stopProcess: async () => stopOutcome },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;

    await expect(manager.closeAll()).rejects.toThrow(AggregateError);
    expect(manager.status(started.value.session_id)).toBeDefined();

    stopOutcome = { status: "verified-cleanup" };
    const retried = await manager.retryCleanupFailures();
    expect(retried.ok).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });

  it("retains a session whose stop threw like an unverified one, and frees it on retry", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    let stop: () => Promise<
      { status: "incomplete"; reason: string } | { status: "verified-cleanup" }
    > = async () => {
      throw new Error("process inspection failed");
    };
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", stopProcess: () => stop() },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;

    const rejection = await manager.closeAll().catch((cause: unknown) => cause);
    expect(rejection).toBeInstanceOf(AggregateError);
    const failure = (rejection as AggregateError).errors[0];
    if (!(failure instanceof AnalysisError))
      throw new Error("expected the shutdown to retain a cleanup failure");
    expect(failure.cleanupIncomplete).toBe(true);
    expect(failure.cleanupResources).toEqual([started.value.session_id]);
    expect(failure.message).toContain("process inspection failed");
    expect(manager.status(started.value.session_id)).toBeDefined();

    stop = async () => ({ status: "verified-cleanup" });
    expect((await manager.retryCleanupFailures()).ok).toBe(true);
    expect(manager.status(started.value.session_id)).toBeUndefined();
  });

  it("does not spawn once shutdown began during the version check", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    let release: () => void = () => undefined;
    const versionCheck = vi.fn(
      () =>
        new Promise<Result<null, AnalysisError>>((resolve) => {
          release = () => resolve(ok(null));
        }),
    );
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", versionCheck },
    );

    const starting = manager.start({ path: "/tmp/f" });
    const closing = manager.closeAll();
    release();
    const started = await starting;
    expect(started.ok).toBe(false);
    if (!started.ok) expect(started.error._tag).toBe("AnalysisInputError");
    expect(versionCheck).toHaveBeenCalledTimes(1);
    expect(spawnProcess).not.toHaveBeenCalled();
    await closing;
  });

  it("does not spawn once cancelled during the version check", async () => {
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
    });
    let release: () => void = () => undefined;
    const versionCheck = vi.fn(
      (_executable: string, signal?: AbortSignal) =>
        new Promise<Result<null, AnalysisError>>((resolve, reject) => {
          release = () => resolve(ok(null));
          signal?.addEventListener("abort", () =>
            reject(new Error("probe aborted")),
          );
        }),
    );
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", versionCheck },
    );
    const controller = new AbortController();

    const starting = manager.start({ path: "/tmp/f" }, controller.signal);
    await Promise.resolve();
    controller.abort();
    const started = await starting;
    expect(started.ok).toBe(false);
    if (!started.ok)
      expect(projectAnalysisError(started.error).code).toBe("cancelled");
    expect(spawnProcess).not.toHaveBeenCalled();
    release();
    await manager.closeAll();
  });
});

describe("Radare2SessionManager provider resolution", () => {
  it("resolves the configured executable for the host platform", async () => {
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const resolveExecutable = vi.fn((command: string) =>
      ok(`C:\\tools\\${command}.exe`),
    );
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "radare2" },
      { spawnProcess, platform: "win32", resolveExecutable },
    );
    const started = await manager.start({ path: "/tmp/f" });
    expect(started.ok).toBe(true);
    expect(resolveExecutable).toHaveBeenCalledWith(
      "radare2",
      expect.anything(),
      "win32",
    );
    expect(spawnProcess).toHaveBeenCalledWith(
      expect.objectContaining({ command: "C:\\tools\\radare2.exe" }),
    );
    control.exit(0);
    await manager.closeAll();
  });

  it("refuses to spawn a bare name when the Windows lookup fails", async () => {
    const { spawnProcess } = createInjectedProcess();
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "radare2", PATH: "" },
      { spawnProcess, platform: "win32" },
    );

    const started = await manager.start({ path: "/tmp/f" });
    expect(started.ok).toBe(false);
    if (!started.ok) {
      expect(started.error._tag).toBe("AnalysisCapabilityUnavailableError");
      expect(started.error.diagnostics).toMatchObject({
        boundary: "provider-lookup",
        lookup_failure: "not_found",
      });
    }
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("hands the version check the executable the lookup resolved", async () => {
    const { spawnProcess, control } = createInjectedProcess({
      startup: (startupControl) => {
        startupControl.output("\0");
      },
    });
    const resolveExecutable = vi.fn((command: string) =>
      ok(`C:\\tools\\${command}.exe`),
    );
    const versionCheck = vi.fn(async () => ok(null));
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "radare2" },
      { spawnProcess, platform: "win32", resolveExecutable, versionCheck },
    );

    const started = await manager.start({ path: "/tmp/f" });
    expect(started.ok).toBe(true);
    expect(versionCheck).toHaveBeenCalledWith(
      "C:\\tools\\radare2.exe",
      expect.anything(),
    );
    expect(manager.executable).toEqual(ok("C:\\tools\\radare2.exe"));
    control.exit(0);
    await manager.closeAll();
  });
});

describe("Radare2SessionManager delivery views", () => {
  it("keeps the session when a reply holds JSON at the Evidence depth limit", async () => {
    let deep = "1";
    for (let index = 0; index < 1000; index += 1) deep = `[${deep}]`;
    const { spawnProcess } = createInjectedProcess({
      startup: (control) => {
        control.output("\0");
      },
      onWrite: (_text, commandControl) => {
        queueMicrotask(() =>
          commandControl.output(
            `${JSON.stringify({ res: deep, error: false, code: 0 })}\0`,
          ),
        );
      },
    });
    const manager = new Radare2SessionManager(
      {},
      { spawnProcess, platform: "linux", frameTimeoutMs: 5_000 },
    );
    const started = await manager.start({ path: "/tmp/f" });
    if (!started.ok) throw started.error;

    const executed = await manager.execute(started.value.session_id, "ij");

    expect(executed.ok).toBe(true);
    if (executed.ok) expect(executed.value.result.parsed).toBeUndefined();
    expect(manager.status(started.value.session_id)).toMatchObject({
      state: "ready",
    });
    await manager.closeAll();
  });
});

describe("Radare2SessionManager startup cleanup retention", () => {
  it("retains an ownership-inspection helper from a failed spawn for cleanup retry", async () => {
    const directory = await createTestTempDirectory("rea-r2-inspect-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const marker = new ProviderCleanupError(
      "process-ownership",
      ["owned-helper-root"],
      { reason: "controlled helper teardown failure" },
    );
    const close = vi.fn(async () => {
      releaseOwnedCleanup(marker);
    });
    const inspection = new DarwinProcessOwnershipInspectionError(
      "controlled compiler failure",
      { cleanupFailure: marker, cleanupOwner: { close } },
    );
    const spawnProcess = vi.fn(async () => {
      throw inspection;
    });
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/selected/r2" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const refused = await manager.start({ path: artifact });
      expect(refused.ok).toBe(false);
      if (refused.ok) return;
      expect(refused.error.cleanupIncomplete).toBe(true);
      expect(refused.error.cleanupResources).toContain("owned-helper-root");
      expect(close).not.toHaveBeenCalled();
      expect(marker.cleanupIncomplete).toBe(true);

      const retried = await manager.retryCleanupFailures();
      expect(retried.ok).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
      expect(refused.error.cleanupIncomplete).toBe(false);
      expect(marker.cleanupIncomplete).toBe(false);
      expect(spawnProcess).toHaveBeenCalledTimes(1);
    } finally {
      await manager.closeAll();
    }
  });

  it("keeps a cleanup owner that fails its retry through closeAll", async () => {
    const directory = await createTestTempDirectory("rea-r2-inspect2-");
    const artifact = join(directory, "fixture.bin");
    await writeFile(artifact, "fixture");
    const marker = new ProviderCleanupError(
      "process-ownership",
      ["owned-helper-root"],
      { reason: "controlled helper teardown failure" },
    );
    let failures = 0;
    const close = vi.fn(async () => {
      failures += 1;
      if (failures === 1) throw new Error("controlled helper close failure");
      releaseOwnedCleanup(marker);
    });
    const inspection = new DarwinProcessOwnershipInspectionError(
      "controlled compiler failure",
      { cleanupFailure: marker, cleanupOwner: { close } },
    );
    const spawnProcess = vi.fn(async () => {
      throw inspection;
    });
    const manager = new Radare2SessionManager(
      { REA_R2_COMMAND: "/selected/r2" },
      { spawnProcess, platform: "linux" },
    );

    try {
      const refused = await manager.start({ path: artifact });
      expect(refused.ok).toBe(false);
      let aggregate: unknown;
      try {
        await manager.closeAll();
      } catch (cause) {
        aggregate = cause;
      }
      expect(aggregate).toBeInstanceOf(AggregateError);
      expect(close).toHaveBeenCalledTimes(1);
      expect(marker.cleanupIncomplete).toBe(true);

      const retried = await manager.retryCleanupFailures();
      expect(retried.ok).toBe(true);
      expect(close).toHaveBeenCalledTimes(2);
      expect(marker.cleanupIncomplete).toBe(false);
    } finally {
      await manager.closeAll();
    }
  });
});
