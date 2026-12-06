import { fileIdentity } from "../fixtures/evidenceSubject.js";
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";

import { describe, expect, it, onTestFinished, vi } from "vitest";

import { digestFile } from "../../src/application/reverse/ReverseEngineeringService.js";
import { ok } from "../../src/domain/result.js";
import {
  findsNoExecutable,
  TestReverseEngineeringService as ReverseEngineeringService,
} from "../support/reverseEngineeringService.js";
import { awaitAcknowledgement } from "../fixtures/lifecycleAcknowledgement.js";
import {
  fixtureCommandRepair,
  ownedFailure,
  ownedOutput,
  providerSnapshot,
} from "../support/reverseEngineeringCompositionFixtures.js";
import { createReverseEngineeringService } from "../../src/composition/reverseEngineering.js";
import { projectAnalysisError } from "../../src/domain/analysisErrorProjection.js";
import {
  AnalysisCancelledError,
  AnalysisInputError,
} from "../../src/domain/analysisErrorCore.js";
import { rizinCommandLimitations } from "../../src/rizin/RizinCommand.js";
import { objdumpCommandLimitations } from "../../src/objdump/ObjdumpCommand.js";
import { createTestTempDirectory } from "../fixtures/temporaryDirectory.js";

it.each(["objdump", "rizin"] as const)(
  "recovers a bounded %s capture after the caller raises output admission",
  async (provider) => {
    const directory = await createTestTempDirectory(
      "rea-reverse-output-admission-",
    );
    const path = join(directory, "input.bin");
    await writeFile(path, "selected artifact");
    const profile = {
      executable: process.execPath,
      arguments: ["-e", "process.stdout.write('complete-output')"],
      repair: fixtureCommandRepair,
      identity: {
        id: "fixture-command",
        name: "Fixture command",
        version: "1",
      },
    };
    const service = new ReverseEngineeringService({
      commands: {
        objdump: () => ok(profile),
        rizin: () => ok(profile),
        radare2: () => ok(profile),
        radiff2: () => ok(profile),
      },
    });
    const inspect = (max_output_bytes: number) =>
      provider === "objdump"
        ? service.inspectWithObjdump({
            operation: "architectures",
            max_output_bytes,
          })
        : service.executeRizinCommand({
            path,
            command: "iI",
            max_output_bytes,
          });
    try {
      const limited = await inspect(8);
      if (!limited.ok) throw limited.error;
      expect(limited.value.normalized_result).toMatchObject({
        stdout: "complete",
        output_budget_bytes: 8,
        output_budget_source: "request",
        output_truncated: true,
        output_limit: {
          control_kind: "parameter",
          parameter: "max_output_bytes",
          effective_value: 8,
          unit: "bytes",
          minimum: 1,
          default_value: 16 * 1024 * 1024,
          applies_at: "next_call",
        },
        completion_status: "unknown",
      });
      expect(limited.value.parameters).toMatchObject({ max_output_bytes: 8 });
      expect(limited.value.limitations).toContainEqual(
        expect.stringContaining("max_output_bytes=8"),
      );
      expect(limited.value.limitations.join(" ")).not.toContain(
        "--max-output-bytes",
      );
      const recovered = await inspect(32);
      if (!recovered.ok) throw recovered.error;
      expect(recovered.value.normalized_result).toMatchObject({
        stdout: "complete-output",
        output_budget_bytes: 32,
        output_budget_source: "request",
        output_truncated: false,
        completion_status: "complete",
      });
      expect(recovered.value.normalized_result).not.toHaveProperty(
        "output_limit",
      );
      expect(recovered.value.parameters).toMatchObject({
        max_output_bytes: 32,
      });
    } finally {
      await service.close();
    }
  },
);

describe("reverse engineering command services", () => {
  it("uses compatible local DWARF link flags and disables debuginfod through the environment", async () => {
    const directory = await createTestTempDirectory("rea-reverse-tools-");
    const path = join(directory, "fixture.bin");
    await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
    const calls: {
      command: string;
      args: readonly string[];
      env: NodeJS.ProcessEnv | undefined;
    }[] = [];
    const service = new ReverseEngineeringService({
      environment: {
        REA_OBJDUMP_COMMAND: "/tools/objdump",
        DEBUGINFOD_URLS: "https://debug.example.invalid",
      },
      runOwned: async (spawn) => {
        calls.push({
          command: spawn.command,
          args: spawn.arguments,
          env: spawn.env,
        });
        return ownedOutput("DWARF output\n", "diagnostic\n");
      },
    });

    const result = await service.inspectWithObjdump({
      path,
      operation: "dwarf",
      follow_debug_links: true,
    });
    if (!result.ok) throw result.error;
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls).toEqual([
      {
        command: resolve("/tools/objdump"),
        args: ["-W", "-WK", path],
        env: expect.objectContaining({ DEBUGINFOD_URLS: "" }),
      },
    ]);
    expect(result.value.normalized_result).toMatchObject({
      stdout: "DWARF output\n",
      stderr: "diagnostic\n",
      exit_code: 0,
      output_truncated: false,
    });
    expect(result.value.provider.id).toBe("objdump.command");
    expect(result.value.subject?.local_path).toBe(path);
  });

  it("marks max-buffer termination as unknown completion while retaining output", async () => {
    const directory = await createTestTempDirectory("rea-objdump-max-buffer-");
    const path = join(directory, "fixture.bin");
    await writeFile(path, "fixture");
    const service = new ReverseEngineeringService({
      runOwned: async () => {
        throw ownedFailure(
          "output-limit",
          ownedOutput("captured partial output", "", {
            exitCode: null,
            signal: "SIGTERM",
            diagnosticTruncated: true,
          }),
        );
      },
    });

    const result = await service.executeRizinCommand({
      path,
      command: "wx 00 @ 0",
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.normalized_result).toMatchObject({
        stdout: "captured partial output",
        exit_code: null,
        output_truncated: true,
        completion_status: "unknown",
      });
      expect(result.value.limitations).toContainEqual(
        expect.stringContaining("max_output_bytes=16777216"),
      );
    }
  });
});

it.each([
  ["file_headers", true, undefined, ["-f"], false],
  ["section_headers", true, undefined, ["-h"], false],
  ["symbols", true, undefined, ["-t"], false],
  ["relocations", true, undefined, ["-r"], false],
  ["disassemble", true, undefined, ["-d"], false],
  ["disassemble_all", true, undefined, ["-D"], false],
  [
    "disassemble",
    true,
    "sample_symbol",
    ["--disassemble=sample_symbol"],
    false,
  ],
  ["dwarf", true, undefined, ["-W", "-WK"], true],
  ["dwarf", false, undefined, ["-W", "-WN"], false],
] as const)(
  "scopes the debug-link limitation to %s when following links is %s",
  async (operation, followDebugLinks, symbol, flags, warns) => {
    const directory = await createTestTempDirectory("rea-objdump-limitations-");
    const path = join(directory, "fixture.bin");
    await writeFile(path, "inert artifact");
    const calls: (readonly string[])[] = [];
    const service = new ReverseEngineeringService({
      environment: { REA_OBJDUMP_COMMAND: "/tools/objdump" },
      runOwned: async (spawn) => {
        calls.push(spawn.arguments);
        return ownedOutput("captured stdout", "captured stderr");
      },
    });

    try {
      const result = await service.inspectWithObjdump({
        path,
        operation,
        follow_debug_links: followDebugLinks,
        ...(symbol === undefined ? {} : { symbol }),
      });
      if (!result.ok) throw result.error;
      expect(calls).toEqual([[...flags, path]]);
      expect(result.value.parameters).toMatchObject({
        path,
        operation,
        follow_debug_links: followDebugLinks,
        ...(symbol === undefined ? {} : { symbol }),
      });
      expect(result.value.parameters.command_arguments).toEqual(calls[0]);
      expect(result.value.normalized_result).toMatchObject({
        stdout: "captured stdout",
        stderr: "captured stderr",
        exit_code: 0,
        output_truncated: false,
        completion_status: "complete",
      });
      expect(
        result.value.limitations.some((text) =>
          text.startsWith("DWARF output"),
        ),
      ).toBe(warns);
    } finally {
      await service.close();
    }
  },
);

it("uses one selected environment snapshot for provider selection and execution", async () => {
  const directory = await createTestTempDirectory("rea-provider-environment-");
  const path = join(directory, "fixture.bin");
  await writeFile(path, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  const selectedEnvironment = {
    REA_RIZIN_COMMAND: "/selected/rizin",
    PATH: "/selected/bin",
    SELECTED_VALUE: "captured",
  };
  const calls: { command: string; env: NodeJS.ProcessEnv | undefined }[] = [];
  const service = createReverseEngineeringService(selectedEnvironment, {
    processes: {
      lookup: findsNoExecutable,
      runOwned: async (spawn) => {
        calls.push({ command: spawn.command, env: spawn.env });
        return ownedOutput("headers");
      },
    },
  });
  selectedEnvironment.REA_RIZIN_COMMAND = "/changed/rizin";
  selectedEnvironment.SELECTED_VALUE = "changed after construction";

  const result = await service.executeRizinCommand({
    path,
    command: "iI",
  });
  expect(result.ok).toBe(true);
  expect(calls).toEqual([
    {
      command: resolve("/selected/rizin"),
      env: {
        REA_RIZIN_COMMAND: "/selected/rizin",
        PATH: "/selected/bin",
        SELECTED_VALUE: "captured",
      },
    },
  ]);
});

it("marks signal-terminated provider commands as unknown completion", async () => {
  const directory = await createTestTempDirectory("rea-provider-signal-exit-");
  const path = join(directory, "fixture.bin");
  await writeFile(path, "fixture");
  let invocation = 0;
  const service = new ReverseEngineeringService({
    runOwned: async () => {
      invocation += 1;
      if (invocation === 1)
        throw ownedFailure(
          "process",
          ownedOutput("partial output", "", {
            exitCode: null,
            signal: "SIGKILL",
          }),
        );
      return ownedOutput("ordinary partial output", "ordinary diagnostic", {
        exitCode: 2,
      });
    },
  });

  const signaled = await service.executeRizinCommand({
    path,
    command: "wx 00 @ 0",
  });
  expect(signaled.ok).toBe(true);
  if (signaled.ok) {
    expect(signaled.value.normalized_result).toMatchObject({
      stdout: "partial output",
      exit_code: null,
      signal: "SIGKILL",
      completion_status: "unknown",
    });
    expect(signaled.value.limitations.join(" ")).toContain("signal");
  }
  const ordinaryExit = await service.executeRizinCommand({
    path,
    command: "iI",
  });
  expect(ordinaryExit.ok).toBe(true);
  if (ordinaryExit.ok) {
    expect(ordinaryExit.value.normalized_result).toMatchObject({
      stdout: "ordinary partial output",
      exit_code: 2,
      signal: null,
      completion_status: "complete",
    });
    expect(ordinaryExit.value.limitations.join(" ")).not.toContain(
      "terminated by signal",
    );
    expect(ordinaryExit.value.limitations).toContainEqual(
      expect.stringMatching(
        /files.*network.*outside the selected artifact.*not bound to Evidence/iu,
      ),
    );
    expect(ordinaryExit.value.limitations).toEqual(
      expect.arrayContaining([
        ...rizinCommandLimitations({ path, command: "iI" }),
      ]),
    );
  }
});

describe("Rizin command service", () => {
  it("defaults Rizin to plain presentation and preserves caller-selected colour on nonzero exits", async () => {
    const directory = await createTestTempDirectory("rea-rizin-");
    const path = join(directory, "fixture with spaces.bin");
    const callerPath = relative(process.cwd(), path);
    await writeFile(path, "fixture");
    const calls: { command: string; args: readonly string[] }[] = [];
    const service = new ReverseEngineeringService({
      environment: { REA_RIZIN_COMMAND: "/tools/rizin" },
      runOwned: async (spawn) => {
        calls.push({ command: spawn.command, args: spawn.arguments });
        return ownedOutput(
          "\u001b[31mpartial data\u001b[0m\n",
          "command error",
          { exitCode: 2 },
        );
      },
    });

    const command = "e scr.color=1;pd 1";
    const result = await service.executeRizinCommand({
      path: callerPath,
      command,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const lookupPath = result.value.subject?.local_path;
    expect(isAbsolute(lookupPath ?? "")).toBe(true);
    expect(fileIdentity(result.value.subject).sha256).toBe(
      createHash("sha256").update("fixture").digest("hex"),
    );
    expect(calls).toEqual([
      {
        command: resolve("/tools/rizin"),
        args: ["-N", "-q", "-e", "scr.color=0", "-c", command, lookupPath],
      },
    ]);
    expect(result.value.normalized_result).toMatchObject({
      stdout: "\u001b[31mpartial data\u001b[0m\n",
      stderr: "command error",
      exit_code: 2,
      completion_status: "complete",
    });
    expect(result.value.limitations.join(" ")).not.toContain(
      "terminated by signal",
    );
    expect(result.value.normalized_result).toMatchObject({
      stdout: "\u001b[31mpartial data\u001b[0m\n",
    });
    expect(result.value.limitations).toContainEqual(
      expect.stringMatching(
        /files.*network.*outside the selected artifact.*not bound to Evidence/iu,
      ),
    );
    expect(result.value.limitations).toEqual(
      expect.arrayContaining([
        ...rizinCommandLimitations({ path: callerPath, command }),
      ]),
    );
    expect(result.value.parameters).toMatchObject({
      path: callerPath,
      command,
      provider_executable: resolve("/tools/rizin"),
    });
    expect(result.value.parameters.command_arguments).toEqual(calls[0]?.args);
    expect(result.value.provider.id).toBe("rizin");
  });

  it.each(["iI\nq", "wx\u0000 00"])(
    "rejects malformed Rizin command %j before launching the provider",
    async (command) => {
      const directory = await createTestTempDirectory("rea-rizin-input-");
      const path = join(directory, "fixture.bin");
      await writeFile(path, "fixture");
      let invoked = false;
      const service = new ReverseEngineeringService({
        runOwned: async () => {
          invoked = true;
          return ownedOutput();
        },
      });

      const result = await service.executeRizinCommand({
        path,
        command,
      });
      expect(result).toMatchObject({
        ok: false,
        error: {
          _tag: "AnalysisInputError",
          operation: "execute_rizin_command",
        },
      });
      expect(invoked).toBe(false);
    },
  );

  it("preserves pre and post artifact digests when an unrestricted Rizin command changes the file", async () => {
    const directory = await createTestTempDirectory("rea-rizin-mutation-");
    const path = join(directory, "fixture.bin");
    await writeFile(path, "before");
    const service = new ReverseEngineeringService({
      runOwned: async () => {
        await writeFile(path, "after");
        return ownedOutput("changed");
      },
    });

    const result = await service.executeRizinCommand({
      path,
      command: "wx 00 @ 0",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fileIdentity(result.value.subject).sha256).toBe(
      createHash("sha256").update("before").digest("hex"),
    );
    expect(result.value.normalized_result).toMatchObject({
      artifact_sha256_after: createHash("sha256").update("after").digest("hex"),
      artifact_changed: true,
    });
    expect(result.value.limitations).toContainEqual(
      expect.stringMatching(
        /may have changed the artifact.*pre-run and post-run digests/iu,
      ),
    );
  });
});

it("passes decoder and map inputs to Rizin before the path and records them", async () => {
  const directory = await createTestTempDirectory("rea-rizin-load-");
  const path = join(directory, "flash.bin");
  await writeFile(path, Buffer.from([0x70, 0x47]));
  const calls: (readonly string[])[] = [];
  const service = new ReverseEngineeringService({
    environment: { REA_RIZIN_COMMAND: "/tools/rizin" },
    runOwned: async (spawn) => {
      calls.push(spawn.arguments);
      return ownedOutput("bx lr\n");
    },
  });
  const input = {
    path,
    command: "pi 1",
    asm_arch: "arm",
    asm_bits: 16,
    asm_cpu: "cortexm",
    base_address: "0x08000000",
  };

  const result = await service.executeRizinCommand(input);
  if (!result.ok) throw result.error;
  const argv = [
    "-N",
    "-q",
    "-e",
    "scr.color=0",
    "-a",
    "arm",
    "-b",
    "16",
    "-e",
    "asm.cpu=cortexm",
    "-n",
    "-m",
    "0x08000000",
    "-c",
    "pi 1",
    path,
  ];
  // The command is the last launch; a provider probe may precede it.
  expect(calls.at(-1)).toEqual(argv);
  expect(result.value.parameters).toMatchObject({
    ...input,
    command_arguments: argv,
  });
  expect(result.value.limitations).toEqual(
    expect.arrayContaining([...rizinCommandLimitations(input)]),
  );
  // Command validity stays unverified independently of decoder/map inputs.
  expect(rizinCommandLimitations(input)).toHaveLength(4);
  expect(
    rizinCommandLimitations({ path, command: "pi 1", asm_bits: 16 }),
  ).toHaveLength(3);
  expect(
    rizinCommandLimitations({ path, command: "pi 1", base_address: "0x0" }),
  ).toHaveLength(3);
  expect(rizinCommandLimitations({ path, command: "pi 1" })).toHaveLength(2);
  expect(
    objdumpCommandLimitations({ operation: "architectures" }),
  ).toHaveLength(1);
  expect(objdumpCommandLimitations({ path, operation: "symbols" })).toEqual([]);
  expect(
    objdumpCommandLimitations({
      path,
      operation: "disassemble",
      symbol: "main",
    }),
  ).toHaveLength(1);
  expect(
    objdumpCommandLimitations({
      path,
      operation: "dwarf",
      follow_debug_links: true,
    }),
  ).toHaveLength(1);
});

it("checks only the spelling and range of decoder and map inputs", async () => {
  const directory = await createTestTempDirectory("rea-rizin-load-input-");
  const path = join(directory, "image.bin");
  await writeFile(path, "image");
  const calls: (readonly string[])[] = [];
  const service = new ReverseEngineeringService({
    runOwned: async (spawn) => {
      calls.push(spawn.arguments);
      return ownedOutput();
    },
  });

  // Rizin's own names: digits first, dotted plugins, '+', '-' and case.
  for (const [selection, flags] of [
    [{ asm_arch: "6502", asm_bits: 8 }, ["-a", "6502", "-b", "8"]],
    [{ asm_arch: "x86.nasm", asm_bits: 64 }, ["-a", "x86.nasm", "-b", "64"]],
    [{ asm_cpu: "c55x+" }, ["-e", "asm.cpu=c55x+"]],
    [{ asm_cpu: "c166-generic" }, ["-e", "asm.cpu=c166-generic"]],
    [{ asm_cpu: "ATxmega128a4u" }, ["-e", "asm.cpu=ATxmega128a4u"]],
    [{ asm_bits: 1 }, ["-b", "1"]],
    [{ base_address: "0x0" }, ["-n", "-m", "0x0"]],
    [
      { base_address: "0xFFFFFFFFFFFFFFFF" },
      ["-n", "-m", "0xFFFFFFFFFFFFFFFF"],
    ],
  ] as const) {
    const result = await service.executeRizinCommand({
      path,
      command: "e asm.arch",
      ...selection,
    });
    if (!result.ok) throw result.error;
    expect(result.value.parameters.command_arguments).toEqual([
      "-N",
      "-q",
      "-e",
      "scr.color=0",
      ...flags,
      "-c",
      "e asm.arch",
      path,
    ]);
  }

  calls.length = 0;
  for (const [field, value] of [
    ["asm_arch", ""],
    ["asm_arch", "arm;q"],
    ["asm_arch", "arm x"],
    ["asm_arch", "-q"],
    ["asm_cpu", "?"],
    ["asm_cpu", "cortex=m"],
    ["asm_bits", 0],
    ["asm_bits", 65],
    ["asm_bits", 16.5],
    ["asm_bits", "16"],
    ["base_address", "0x"],
    ["base_address", "08000000"],
    ["base_address", "0X08000000"],
    ["base_address", "0x10000000000000000"],
  ] as const) {
    const result = await service.executeRizinCommand({
      path,
      command: "e asm.arch",
      [field]: value,
    });
    if (result.ok) throw new Error(`${field}=${String(value)} was accepted`);
    expect(projectAnalysisError(result.error)).toMatchObject({
      code: "invalid_request",
      details: {
        operation: "execute_rizin_command",
        issues: [expect.objectContaining({ path: [field] })],
      },
    });
  }
  expect(calls).toEqual([]);
});

it("retains partial Evidence when a provider command times out", async () => {
  const directory = await createTestTempDirectory("rea-rizin-timeout-partial-");
  const path = join(directory, "fixture.bin");
  await writeFile(path, "before");
  const service = new ReverseEngineeringService({
    runOwned: async () => {
      throw ownedFailure(
        "timeout",
        ownedOutput("captured before timeout", "still running", {
          exitCode: null,
          signal: "SIGTERM",
        }),
      );
    },
  });

  const result = await service.executeRizinCommand({
    path,
    command: "wx 00 @ 0",
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error._tag).toBe("AnalysisTimeoutError");
    expect(JSON.stringify(result.error.partialObservation)).not.toContain(
      "command_timeout_ms",
    );
    expect(result.error.partialObservation).toMatchObject({
      operation: "execute_rizin_command",
      normalized_result: {
        stdout: "captured before timeout",
        stderr: "still running",
        completion_status: "unknown",
        signal: "SIGTERM",
        artifact_sha256_after: expect.any(String),
      },
      raw_result: null,
    });
    expect(JSON.stringify(projectAnalysisError(result.error))).toContain(
      "captured before timeout",
    );
    const projected = projectAnalysisError(result.error);
    expect(projected.message).toContain("command_timeout_ms");
    // The deadline names the provider whose command it bounded.
    expect(projected.message).toContain("rizin command");
    expect(projected.message).not.toContain("objdump");
    expect(projected.message).toContain("120000 ms");
    expect(projected.remediation.action).toContain("120000");
  }
});

it("keeps a selected architecture deadline on Evidence", async () => {
  const service = new ReverseEngineeringService({
    runOwned: async () => ownedOutput("elf64-x86-64\n"),
  });
  const selected = await service.inspectWithObjdump({
    operation: "architectures",
    command_timeout_ms: 5_000,
  });
  expect(selected.ok).toBe(true);
  if (!selected.ok) return;
  expect(selected.value.parameters).toMatchObject({
    operation: "architectures",
    command_timeout_ms: 5_000,
  });
  expect(selected.value.parameters).not.toHaveProperty("path");

  const omitted = await service.inspectWithObjdump({
    operation: "architectures",
  });
  expect(omitted.ok).toBe(true);
  if (!omitted.ok) return;
  expect(omitted.value.parameters).not.toHaveProperty("command_timeout_ms");
});

it("shares one preflight deadline across stat and digest", async () => {
  const stat = async (): Promise<Stats> => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    return { isFile: () => true } as Stats;
  };
  const open = () => {
    const stream = new PassThrough();
    return stream as unknown as ReturnType<
      typeof import("node:fs").createReadStream
    >;
  };
  // The 150 ms stat and the stalled digest share one 200 ms deadline on a
  // fake clock: the digest must time out at 200 ms, not 150 + 200 ms.
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let outcome: unknown;
  void digestFile("/tmp/rea-preflight-deadline", {
    stat,
    timeoutMs: 200,
    open,
  }).then(
    () => {
      outcome = "digested";
    },
    (cause: unknown) => {
      outcome = cause;
    },
  );
  await vi.advanceTimersByTimeAsync(199);
  expect(outcome).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(outcome).toMatchObject({ code: "ETIMEDOUT" });
});

/** Joins a destroyed stream's close within a bound. */
const joinClose = async (stream: Readable): Promise<void> => {
  if (stream.closed) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve) => stream.once("close", () => resolve())),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("the stalled stream did not close")),
          1_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * A stream whose open stalls, as on an unresponsive mount, until the test
 * answers it. `release` answers the open, even after a failed assertion, and
 * joins the stream's close within a bound.
 */
const stalledOpen = () => {
  let held: (() => void) | undefined;
  const stream = new Readable({
    construct(callback) {
      held = callback;
    },
    read() {},
  });
  const answer = (): void => {
    const callback = held;
    held = undefined;
    callback?.();
  };
  const release = async (): Promise<void> => {
    answer();
    stream.destroy();
    await joinClose(stream);
  };
  return { stream, answer, release };
};

/**
 * A stream that opens and then holds a read, as an unresponsive mount can,
 * until the test answers it. Like a file stream, it closes only after the read
 * in flight returns. `release` answers the read, even after a failed
 * assertion, and joins the stream's close within a bound.
 */
const stalledRead = () => {
  let held: (() => void) | undefined;
  const stream = new Readable({
    read() {},
    destroy(error, callback) {
      held = () => callback(error);
    },
  });
  queueMicrotask(() => stream.emit("open", 3));
  const answer = (): void => {
    const callback = held;
    held = undefined;
    callback?.();
  };
  const release = async (): Promise<void> => {
    stream.destroy();
    answer();
    await joinClose(stream);
  };
  return { stream, answer, release };
};

/**
 * A stream that reads its content and then holds its close, as an
 * unresponsive mount can, until the test answers it. `release` answers the
 * close, even after a failed assertion, and joins it within a bound.
 */
const stalledClose = () => {
  let held: (() => void) | undefined;
  const stream = new Readable({
    read() {
      this.push(Buffer.from("x"));
      this.push(null);
    },
    destroy(error, callback) {
      held = () => callback(error);
    },
  });
  const answer = (): void => {
    const callback = held;
    held = undefined;
    callback?.();
  };
  const release = async (): Promise<void> => {
    stream.destroy();
    answer();
    await joinClose(stream);
  };
  return { stream, answer, release };
};

it.each(["deadline", "cancellation"] as const)(
  "ends a digest on its %s while the file's open is still pending",
  async (interruption) => {
    const controller = new AbortController();
    const stat = async (): Promise<Stats> => ({ isFile: () => true }) as Stats;
    let stalled: ReturnType<typeof stalledOpen> | undefined;
    const open = () => {
      stalled = stalledOpen();
      return stalled.stream as unknown as ReturnType<
        typeof import("node:fs").createReadStream
      >;
    };
    try {
      const digest = digestFile("/tmp/rea-stalled-open", {
        signal: controller.signal,
        stat,
        timeoutMs: interruption === "deadline" ? 50 : 10_000,
        open,
      }).catch((cause: unknown) => cause);
      if (interruption === "cancellation")
        setTimeout(() => controller.abort("stop the digest"), 20);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const failure = await Promise.race([
        digest,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("still waiting"), 1_000);
        }),
      ]);
      clearTimeout(timer);
      expect(failure).toMatchObject(
        interruption === "deadline"
          ? { code: "ETIMEDOUT" }
          : { _tag: "AnalysisCancelledError", cause: "stop the digest" },
      );
      expect(stalled?.stream.destroyed).toBe(true);
    } finally {
      await stalled?.release();
    }
  },
);

it.each([
  ["open", stalledOpen],
  ["read", stalledRead],
  ["close", stalledClose],
] as const)(
  "ends a hash at its deadline on a stalled %s, and a later hash of the path starts its own read",
  async (operation, stall) => {
    const stat = async (): Promise<Stats> => ({ isFile: () => true }) as Stats;
    let stalled: ReturnType<typeof stall> | undefined;
    const opened: Readable[] = [];
    // The first stream stalls until the test answers it; a later one reads "x".
    const open = () => {
      const stream =
        opened.length === 0
          ? (stalled = stall()).stream
          : Readable.from([Buffer.from("x")]);
      opened.push(stream);
      return stream as unknown as ReturnType<
        typeof import("node:fs").createReadStream
      >;
    };
    const path = `/tmp/rea-unreturned-${operation}`;
    try {
      await expect(
        digestFile(path, { stat, timeoutMs: 50, open }),
      ).rejects.toMatchObject({ code: "ETIMEDOUT" });
      expect(stalled?.stream.destroyed).toBe(true);
      // Nothing tracks the stalled step, so the next hash does not wait for it.
      await expect(
        digestFile(path, { stat, timeoutMs: 1_000, open }),
      ).resolves.toBe(createHash("sha256").update("x").digest("hex"));
      expect(opened).toHaveLength(2);
    } finally {
      await stalled?.release();
    }
  },
);

it("lets hashes of the same path read at the same time", async () => {
  const stat = async (): Promise<Stats> => ({ isFile: () => true }) as Stats;
  const opened: Readable[] = [];
  let acknowledge: (() => void) | undefined;
  const bothOpened = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  const open = () => {
    const stream = new Readable({ read() {} });
    opened.push(stream);
    if (opened.length === 2) acknowledge?.();
    return stream as unknown as ReturnType<
      typeof import("node:fs").createReadStream
    >;
  };
  const path = "/tmp/rea-concurrent-digest";
  const digests = Promise.allSettled([
    digestFile(path, { stat, timeoutMs: 1_000, open }),
    digestFile(path, { stat, timeoutMs: 1_000, open }),
  ]);
  try {
    // Neither hash waits for the other: both open the file before either
    // reads it.
    await awaitAcknowledgement(bothOpened, digests, "the second hash's open");
    for (const stream of opened) {
      stream.push("x");
      stream.push(null);
    }
    const expected = createHash("sha256").update("x").digest("hex");
    expect(await digests).toEqual([
      { status: "fulfilled", value: expected },
      { status: "fulfilled", value: expected },
    ]);
  } finally {
    // A failed wait leaves the hashes reading; end them and join them.
    for (const stream of opened) stream.destroy(new Error("test finished"));
    await digests;
  }
});

it("retains an explicit null reason when digest admission is already cancelled", async () => {
  const controller = new AbortController();
  controller.abort(null);
  await expect(
    digestFile("/tmp/rea-cancelled-digest", { signal: controller.signal }),
  ).rejects.toMatchObject({
    _tag: "AnalysisCancelledError",
    cause: null,
  });
});

it("retains an object reason when cancellation interrupts an active digest stream", async () => {
  const controller = new AbortController();
  const reason = { source: "caller digest cancellation" };
  const stat = async (): Promise<Stats> => ({ isFile: () => true }) as Stats;
  const open = () => {
    const stream = new PassThrough();
    queueMicrotask(() => controller.abort(reason));
    return stream as unknown as ReturnType<
      typeof import("node:fs").createReadStream
    >;
  };
  const failure: unknown = await digestFile("/tmp/rea-cancelled-stream", {
    signal: controller.signal,
    stat,
    timeoutMs: 1_000,
    open,
  }).catch((cause: unknown) => cause);
  expect(failure).toBeInstanceOf(AnalysisCancelledError);
  if (!(failure instanceof AnalysisCancelledError))
    throw new Error("Expected digest cancellation");
  expect(failure.cause).toBe(reason);
});

it("forwards selected and omitted deadlines through the production command runner", async () => {
  const directory = await createTestTempDirectory("rea-owned-timeout-");
  const path = join(directory, "fixture.bin");
  await writeFile(path, "before");
  const timeouts: (number | null)[] = [];
  const service = new ReverseEngineeringService({
    runOwned: async (_spawn, limits) => {
      timeouts.push(limits.timeoutMs);
      return providerSnapshot();
    },
  });
  const selected = await service.executeRizinCommand({
    path,
    command: "i",
    command_timeout_ms: 5_000,
  });
  expect(selected.ok).toBe(true);
  const omitted = await service.executeRizinCommand({
    path,
    command: "i",
  });
  expect(omitted.ok).toBe(true);
  expect(timeouts).toEqual([5_000, 120_000]);
});

it("applies a caller-selected one-shot deadline on the next call", async () => {
  const directory = await createTestTempDirectory(
    "rea-rizin-timeout-selected-",
  );
  const path = join(directory, "fixture.bin");
  await writeFile(path, "before");
  const timeouts: number[] = [];
  const service = new ReverseEngineeringService({
    runOwned: async (_spawn, limits) => {
      timeouts.push(limits.timeoutMs ?? -1);
      throw ownedFailure(
        "timeout",
        ownedOutput("", "", { exitCode: null, signal: "SIGTERM" }),
      );
    },
  });

  const selected = await service.executeRizinCommand({
    path,
    command: "i",
    command_timeout_ms: 5_000,
  });
  expect(selected.ok).toBe(false);
  if (!selected.ok) {
    expect(selected.error).toMatchObject({ timeoutMs: 5_000 });
    expect(projectAnalysisError(selected.error).message).toContain("5000 ms");
    expect(selected.error.partialObservation).toMatchObject({
      parameters: { command_timeout_ms: 5_000 },
    });
  }
  expect(timeouts).toEqual([5_000]);
  for (const command_timeout_ms of [0, 2_147_483_648]) {
    const rejected = await service.executeRizinCommand({
      path,
      command: "i",
      command_timeout_ms,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error._tag).toBe("AnalysisInputError");
  }
});

it("preserves raw byte counts when cancellation rejects invalid UTF-8 output", async () => {
  const directory = await createTestTempDirectory(
    "rea-rizin-abort-invalid-utf8-",
  );
  const path = join(directory, "fixture.bin");
  await writeFile(path, "fixture");
  const controller = new AbortController();
  const service = new ReverseEngineeringService({
    runOwned: async () => {
      controller.abort();
      throw ownedFailure(
        "cancelled",
        ownedOutput("�", "€", {
          stdout: { text: "�", bytes: 1, observedBytes: 1 },
          exitCode: null,
        }),
        { cancellation: { reason: controller.signal.reason } },
      );
    },
  });

  const result = await service.executeRizinCommand(
    { path, command: "iI" },
    { signal: controller.signal },
  );
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.capturedOutput).toMatchObject({
      stdout: "�",
      stderr: "€",
      stdout_bytes: 1,
      stderr_bytes: 3,
    });
  }
});

it("preserves provider facts when cancellation interrupts the post-run digest", async () => {
  const directory = await createTestTempDirectory("rea-rizin-digest-cancel-");
  const path = join(directory, "fixture.bin");
  await writeFile(path, "fixture");
  const controller = new AbortController();
  const service = new ReverseEngineeringService({
    runOwned: async () => {
      controller.abort();
      return ownedOutput("", "", {
        stdout: {
          text: "�",
          bytes: 1,
          observedBytes: 1,
          invalidUtf8: true,
        },
        stderr: {
          text: "�",
          bytes: 1,
          observedBytes: 1,
          invalidUtf8: true,
        },
      });
    },
  });

  const result = await service.executeRizinCommand(
    { path, command: "iI" },
    { signal: controller.signal },
  );
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error._tag).toBe("AnalysisCancelledError");
    expect(result.error.capturedOutput).toMatchObject({
      stdout: "�",
      stderr: "�",
      stdout_bytes: 1,
      stderr_bytes: 1,
      exit_code: 0,
      signal: null,
    });
    expect(result.error.partialObservation).toMatchObject({
      normalized_result: {
        stdout: "�",
        exit_code: null,
        completion_status: "unknown",
        artifact_sha256_after: null,
      },
      raw_result: null,
      limitations: expect.arrayContaining([
        expect.stringContaining("cancellation interrupted the digest"),
      ]),
    });
  }
});

describe("Radare2 command service", () => {
  it("returns radare2 evidence for a successful command", async () => {
    const directory = await createTestTempDirectory("rea-radare2-happy-");
    const path = join(directory, "fixture.bin");
    await writeFile(path, "fixture");
    const service = new ReverseEngineeringService({
      runOwned: async () => ownedOutput("bin info"),
    });

    const result = await service.executeRadare2Command({
      path,
      command: "ij",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.provider.id).toBe("radare2");
    expect(result.value.normalized_result).toMatchObject({
      stdout: "bin info",
      stderr: "",
      exit_code: 0,
      completion_status: "complete",
    });
    expect(result.value.limitations.join(" ")).toContain(
      "not bound to Evidence",
    );
  });

  it("rejects multiline Radare2 command input before launching the provider", async () => {
    const directory = await createTestTempDirectory("rea-radare2-input-");
    const path = join(directory, "fixture.bin");
    await writeFile(path, "fixture");
    let invoked = false;
    const service = new ReverseEngineeringService({
      runOwned: async () => {
        invoked = true;
        return ownedOutput();
      },
    });

    const result = await service.executeRadare2Command({
      path,
      command: "ij\nq",
    });
    expect(result.ok).toBe(false);
    expect(invoked).toBe(false);
    if (!result.ok) expect(result.error._tag).toBe("AnalysisInputError");
  });
});

describe("radiff2 comparison service", () => {
  it("returns radiff2 evidence for a function-level comparison", async () => {
    const directory = await createTestTempDirectory("rea-radiff2-");
    const pathA = join(directory, "a.bin");
    const pathB = join(directory, "b.bin");
    await writeFile(pathA, "fixture-a");
    await writeFile(pathB, "fixture-b");
    const service = new ReverseEngineeringService({
      runOwned: async () => ownedOutput('[{"match":"MATCH"}]'),
    });

    const result = await service.compareWithRadiff2({
      path_a: pathA,
      path_b: pathB,
      operation: "functions",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.provider.id).toBe("radiff2");
    expect(result.value.normalized_result).toMatchObject({
      stdout: '[{"match":"MATCH"}]',
      exit_code: 0,
      completion_status: "complete",
    });
  });

  it("names path_a when the first artifact cannot be read", async () => {
    const directory = await createTestTempDirectory("rea-radiff2-path-a-");
    const service = new ReverseEngineeringService({
      runOwned: async () => {
        throw new Error("A missing first artifact must refuse before launch");
      },
    });
    const result = await service.compareWithRadiff2({
      path_a: join(directory, "missing-a.bin"),
      path_b: join(directory, "missing-b.bin"),
      operation: "functions",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(AnalysisInputError);
    if (!(result.error instanceof AnalysisInputError)) return;
    expect(result.error.issues).toEqual([
      expect.objectContaining({ path: ["path_a"], reason: "invalid_value" }),
    ]);
    expect(projectAnalysisError(result.error)).toMatchObject({
      details: {
        issues: [expect.objectContaining({ path: ["path_a"] })],
      },
    });
  });

  it("rejects an unknown operation before launching the provider", async () => {
    let invoked = false;
    const service = new ReverseEngineeringService({
      runOwned: async () => {
        invoked = true;
        return ownedOutput();
      },
    });
    const result = await service.compareWithRadiff2({
      path_a: "/tmp/a",
      path_b: "/tmp/b",
      operation: "unknown" as "functions",
    });
    expect(result.ok).toBe(false);
    expect(invoked).toBe(false);
  });
});
