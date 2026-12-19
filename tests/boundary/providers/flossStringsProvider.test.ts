import { createHash } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";
import { describe, expect, test, vi } from "vitest";

import { FlossStringsService } from "../../../src/application/floss/FlossStringsService.js";
import { createFlossStringsService } from "../../../src/composition/floss.js";
import {
  FlossStringsProvider,
  type FlossLauncher,
} from "../../../src/floss/FlossStringsProvider.js";
import { flossStringsSchema } from "../../../src/domain/floss/flossStrings.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { ok } from "../../../src/domain/result.js";
import { PrivateRuntimeRoot } from "../../../src/process/PrivateRuntimeRoot.js";
import { cleanupOwnedProcessGroup } from "../../../src/process/ProcessOwnership.js";
import { spawnOwnedProviderProcess } from "../../../src/process/ProviderProcess.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import {
  FLOSS_STUB_SAMPLE as SAMPLE,
  flossStubService as stubService,
  writeFlossStub,
} from "../../fixtures/floss/flossStub.js";
import { expectProviderLaunchCleanup } from "../../support/process/expectProviderLaunchCleanup.js";
import { waitForTestPidFile } from "../../support/process/pidFile.js";
import { testWaitDeadline } from "../../support/testWait.js";

const it = test.skipIf(process.platform === "win32");

const stubPid = (args: string, running?: Promise<unknown>): Promise<number> => {
  const published = waitForTestPidFile(`${args}.pid`, testWaitDeadline());
  if (running === undefined) return published;
  const settledFirst = running.then((result) => {
    throw new Error(
      `FLOSS inspection settled before the stand-in started: ${JSON.stringify(result)}`,
    );
  });
  settledFirst.catch(() => undefined);
  return Promise.race([published, settledFirst]);
};

const fixture = async (mode: string) => {
  const root = await createTestTempDirectory("rea-floss-provider-");
  const command = await writeFlossStub(root);
  const sample = join(root, "sample.exe");
  await writeFile(sample, SAMPLE);
  const args = join(root, "args.json");
  const service = stubService(command, {
    ...process.env,
    FLOSS_STUB_MODE: mode,
    FLOSS_STUB_ARGS: args,
  });
  return { root, command, sample, args, service };
};

describe("inspect_floss_strings with a FLOSS stand-in", () => {
  it("binds recovered strings to the file digest and passes argv without a shell", async () => {
    const { sample, args, service } = await fixture("strings");
    const result = await service.inspect({ path: sample });
    if (!result.ok) throw result.error;
    const report = flossStringsSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
      cwd: string;
    };
    expect(recorded.args.slice(0, -1)).toEqual([
      "-j",
      "--large-file",
      "-n",
      "4",
      "--only",
      "stack",
      "tight",
      "decoded",
      "--",
    ]);
    const snapshotTarget = recorded.args.at(-1)!;
    expect(snapshotTarget).not.toBe(sample);
    expect(recorded.cwd).toBe(parse(snapshotTarget).root);
    await expect(stat(dirname(snapshotTarget))).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(report.artifact).toEqual({
      path: sample,
      sha256: createHash("sha256").update(SAMPLE).digest("hex"),
      bytes: SAMPLE.length,
    });
    expect(report.string_types).toEqual(["stack", "tight", "decoded"]);
    expect(report.min_length).toBe(4);
    expect(report.floss).toEqual({
      version: "3.1.1",
      imagebase: 0x400000,
      min_length: 4,
      language: "unknown",
      runtime_seconds: 2.5,
    });
    expect(report.strings).toEqual([
      {
        type: "stack",
        string: "kernel32.dll",
        encoding: "ASCII",
        offset: 0x20,
        function: 0x401000,
        program_counter: 0x401050,
        address: null,
        address_type: null,
        decoded_at: null,
        decoding_routine: null,
      },
      expect.objectContaining({ type: "stack", string: "VirtualAlloc" }),
      {
        type: "decoded",
        string: "http://example.invalid/c2",
        encoding: "UTF-16LE",
        offset: null,
        function: null,
        program_counter: null,
        address: 0x5000,
        address_type: "HEAP",
        decoded_at: 0x401300,
        decoding_routine: 0x401400,
      },
    ]);
    expect(report.classes).toEqual([
      {
        type: "stack",
        examined: true,
        count: 2,
        listed: 2,
        runtime_seconds: 0.4,
      },
      {
        type: "tight",
        examined: true,
        count: 0,
        listed: 0,
        runtime_seconds: 0.2,
      },
      {
        type: "decoded",
        examined: true,
        count: 1,
        listed: 1,
        runtime_seconds: 0.6,
      },
    ]);
    expect(report.coverage).toEqual({
      status: "complete",
      strings: 3,
      listed_strings: 3,
    });
    expect(report.limits).toEqual({
      max_strings: { value: 2000, source: "default" },
      max_output_bytes: { value: 64 * 1024 * 1024, source: "default" },
      command_timeout_ms: { value: 600_000, source: "default" },
      max_file_bytes: 512 * 1024 * 1024,
    });
    expect(result.value.subject).toMatchObject({
      local_path: sample,
      identity: { sha256: report.artifact.sha256 },
    });
    await expect(service.close()).resolves.toBeUndefined();
  });

  it("passes the selected classes, length and format and reports unlisted strings as partial", async () => {
    const { sample, args, service } = await fixture("strings");
    const result = await service.inspect({
      path: sample,
      string_types: ["decoded", "stack"],
      min_length: 6,
      format: "sc32",
      max_strings: 1,
    });
    if (!result.ok) throw result.error;
    const report = flossStringsSchema.parse(result.value.normalized_result);
    const recorded = JSON.parse(await readFile(args, "utf8")) as {
      args: string[];
    };
    expect(recorded.args.slice(0, -1)).toEqual([
      "-j",
      "--large-file",
      "-n",
      "6",
      "-f",
      "sc32",
      "--only",
      "stack",
      "decoded",
      "--",
    ]);
    expect(report.string_types).toEqual(["stack", "decoded"]);
    expect(report.strings.map((entry) => entry.string)).toEqual([
      "kernel32.dll",
    ]);
    expect(report.coverage).toEqual({
      status: "partial",
      strings: 3,
      listed_strings: 1,
    });
    expect(report.limits.max_strings).toEqual({ value: 1, source: "request" });
    expect(report.limitations).toContain(
      "2 of 3 strings are counted but not listed because max_strings is 1.",
    );
  });

  it("reports a requested class FLOSS did not examine as partial coverage", async () => {
    const { sample, service } = await fixture("strings");
    const result = await service.inspect({
      path: sample,
      string_types: ["static", "stack"],
    });
    if (!result.ok) throw result.error;
    const report = flossStringsSchema.parse(result.value.normalized_result);
    expect(report.classes[0]).toMatchObject({
      type: "static",
      examined: false,
      count: 0,
    });
    expect(report.coverage.status).toBe("partial");
    expect(report.limitations).toContain(
      "FLOSS did not examine static strings for this file, so their absence is not evidence.",
    );
  });

  it("reports a file FLOSS refuses as invalid input on path", async () => {
    const { sample, service } = await fixture("unsupported");
    const result = await service.inspect({ path: sample });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error._tag).toBe("AnalysisInputError");
    expect(result.error.userMessage).toContain(
      "supports the following formats",
    );
    expect(result.error.userMessage).toContain(sample);
  });

  it.each(["failed", "corrupt-traceback", "logged-corrupt"])(
    "does not report an unrecognized FLOSS failure (%s) as invalid input",
    async (mode) => {
      const { sample, service } = await fixture(mode);
      const result = await service.inspect({ path: sample });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).not.toBe("AnalysisInputError");
    },
  );

  it("refuses stdout that is not a FLOSS result document", async () => {
    const { sample, service } = await fixture("garbage");
    const result = await service.inspect({ path: sample });
    expect(!result.ok && result.error._tag).toBe("AnalysisOutputError");
    if (result.ok) return;
    expect(result.error.capturedOutput).toMatchObject({
      stdout: "this is not json\n",
      stdout_bytes: Buffer.byteLength("this is not json\n"),
    });
  });

  it("refuses a snapshot that changed during the run", async () => {
    const { sample, service } = await fixture("mutate");
    const result = await service.inspect({ path: sample });
    expect(!result.ok && result.error._tag).toBe(
      "AnalysisArtifactChangedError",
    );
  });

  it("cancels a running analysis and leaves nothing to clean up", async () => {
    const { sample, args, service } = await fixture("hang");
    const controller = new AbortController();
    const pending = service.inspect(
      { path: sample },
      { signal: controller.signal },
    );
    try {
      const pid = await stubPid(args, pending);
      controller.abort();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cleanupIncomplete).toBe(false);
      await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    } finally {
      controller.abort();
      await pending;
      await service.close();
    }
  });

  it("retains a failed process cleanup and retries it before the next run", async () => {
    const { command, sample, args } = await fixture("hang");
    let attempts = 0;
    const launcher: FlossLauncher = async (spawn) => {
      const launched = await spawnOwnedProviderProcess(spawn);
      const cleanup =
        launched.cleanup ??
        (() => cleanupOwnedProcessGroup(launched.ownership));
      return {
        ...launched,
        cleanup: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("injected cleanup failure");
          return cleanup();
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, FLOSS_STUB_MODE: "hang", FLOSS_STUB_ARGS: args },
      launcher,
    );
    try {
      const first = await service.inspect({
        path: sample,
        command_timeout_ms: 300,
      });
      expect(first.ok).toBe(false);
      if (first.ok) return;
      expect(first.error.cleanupIncomplete).toBe(true);
      const pid = await stubPid(args);
      const second = await service.inspect({
        path: sample,
        command_timeout_ms: 300,
      });
      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.error._tag).toBe("AnalysisTimeoutError");
      expect(second.error.cleanupIncomplete).toBe(false);
      expect(JSON.stringify(projectAnalysisError(second.error))).toContain(
        "floss.command_timeout_ms",
      );
      await expectProviderLaunchCleanup([{ pid, cwd: undefined }]);
    } finally {
      await service.close();
    }
  });

  const completedRunService = (
    command: string,
    close: (real: PrivateRuntimeRoot) => Promise<void>,
  ) => {
    const environment = { ...process.env, FLOSS_STUB_MODE: "strings" };
    const roots: string[] = [];
    const service = new FlossStringsService(
      new FlossStringsProvider({
        environment,
        selectCommand: () => ok(command),
        createRuntime: async () => {
          const real = await PrivateRuntimeRoot.create({
            prefix: "rea-floss-",
          });
          roots.push(real.path);
          return { path: real.path, close: () => close(real) };
        },
      }),
      environment,
    );
    return { service, roots };
  };

  const retainedStrings = (partialObservation: unknown): string[] => {
    const evidence = partialObservation as {
      normalized_result?: unknown;
      operation?: string;
    };
    expect(evidence.operation).toBe("inspect_floss_strings");
    return flossStringsSchema
      .parse(evidence.normalized_result)
      .strings.map((entry) => entry.string);
  };

  it("retains completed strings and retries failed snapshot cleanup before the next run", async () => {
    const { command, sample } = await fixture("strings");
    let closeAttempts = 0;
    const { service, roots } = completedRunService(command, async (real) => {
      closeAttempts += 1;
      if (closeAttempts === 1)
        throw new Error("injected snapshot root cleanup failure");
      return real.close();
    });
    try {
      const first = await service.inspect({ path: sample });
      expect(first.ok).toBe(false);
      if (first.ok) return;
      expect(first.error.cleanupIncomplete).toBe(true);
      expect(retainedStrings(first.error.partialObservation)).toEqual([
        "kernel32.dll",
        "VirtualAlloc",
        "http://example.invalid/c2",
      ]);
      await expect(stat(roots[0]!)).resolves.toBeDefined();
      const second = await service.inspect({ path: sample });
      expect(second.ok, JSON.stringify(second)).toBe(true);
      expect(closeAttempts).toBe(3);
      expect(first.error.cleanupIncomplete).toBe(false);
      await expect(stat(roots[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await service.close();
    }
  });

  it("retains completed strings and the caller's reason when cancelled during snapshot cleanup", async () => {
    const { command, sample } = await fixture("strings");
    const controller = new AbortController();
    const reason = new Error("cancelled during snapshot cleanup");
    const { service, roots } = completedRunService(command, async (real) => {
      controller.abort(reason);
      return real.close();
    });
    try {
      const result = await service.inspect(
        { path: sample },
        { signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cause).toBe(reason);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(retainedStrings(result.error.partialObservation)).toEqual([
        "kernel32.dll",
        "VirtualAlloc",
        "http://example.invalid/c2",
      ]);
      await expect(stat(roots[0]!)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await service.close();
    }
  });

  it("retains completed strings and the caller's reason when cancelled during process cleanup", async () => {
    const { command, sample } = await fixture("strings");
    const controller = new AbortController();
    const reason = new Error("cancelled during process cleanup");
    const launcher: FlossLauncher = async (spawn) => {
      const launched = await spawnOwnedProviderProcess(spawn);
      return {
        ...launched,
        cleanup: async () => {
          controller.abort(reason);
          return cleanupOwnedProcessGroup(launched.ownership);
        },
      };
    };
    const service = stubService(
      command,
      { ...process.env, FLOSS_STUB_MODE: "strings" },
      launcher,
    );
    try {
      const result = await service.inspect(
        { path: sample },
        { signal: controller.signal },
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error._tag).toBe("AnalysisCancelledError");
      expect(result.error.cause).toBe(reason);
      expect(result.error.cleanupIncomplete).toBe(false);
      expect(retainedStrings(result.error.partialObservation)).toEqual([
        "kernel32.dll",
        "VirtualAlloc",
        "http://example.invalid/c2",
      ]);
    } finally {
      await service.close();
    }
  });

  it.each([
    {
      name: "a missing configured path",
      environment: (root: string) => ({
        ...process.env,
        REA_FLOSS_COMMAND: join(root, "missing-floss"),
      }),
      reason: "was not found or is not an executable file",
    },
    {
      name: "a bare name missing from PATH",
      environment: (root: string) => ({ PATH: root }),
      reason: "The floss command floss was not found on PATH.",
    },
  ])(
    "refuses $name before copying the selected file",
    async ({ environment, reason }) => {
      const { root, sample } = await fixture("strings");
      const createRuntime = vi.spyOn(PrivateRuntimeRoot, "create");
      try {
        const service = createFlossStringsService(environment(root));
        const result = await service.inspect({ path: sample });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(createRuntime).not.toHaveBeenCalled();
        expect(result.error._tag).toBe("AnalysisCapabilityUnavailableError");
        expect(result.error.message).toContain(reason);
        expect(result.error.userMessage).toContain("Ask the person");
        expect(result.error.userMessage).toContain("REA_FLOSS_COMMAND");
      } finally {
        createRuntime.mockRestore();
      }
    },
  );
});
