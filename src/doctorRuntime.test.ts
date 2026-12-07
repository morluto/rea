import { createFakeJdk } from "../tests/fixtures/android/jadxJavaHome.js";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it as test, vi } from "vitest";
import { withVerifierCleanup } from "../scripts/lib/verifier-cleanup.mjs";
import { awaitAcknowledgement } from "../tests/fixtures/lifecycleAcknowledgement.js";

import { FirmwareDoctor } from "./firmware/FirmwareDoctor.js";
import {
  createSystemDoctorHost,
  selectedProviderSettings,
  settingAffectsProbe,
} from "./doctorRuntime.js";
import { DOCTOR_PROVIDER_IDS } from "./domain/doctorProviderIds.js";
import { providerRegistrationEnvironment } from "./application/SetupRegistrationEnvironment.js";
import { createTestTempDirectory } from "../tests/fixtures/temporaryDirectory.js";
import { writeJadxJarInventory } from "../tests/fixtures/android/jadxJar.js";
import * as privateDisplay from "./hopper/LinuxPrivateDisplayProbe.js";
import * as pythonRuntime from "./application/LinuxHopperPython.js";
import * as kunaDoctor from "./kuna/KunaDoctor.js";
import { err, ok } from "./domain/result.js";
import { AnalysisError } from "./domain/analysisErrorBase.js";
import { AnalysisCancelledError } from "./domain/analysisErrorCore.js";
import {
  createDoctorHostFixture,
  scopeChecksOf,
} from "./application/Doctor.fixture.js";
import { runDoctor, runDoctorOwned } from "./application/Doctor.js";
import { MAC_HOPPER_SYSTEM_LAUNCHER } from "./hopperPaths/MacHopperPaths.js";
import { waitForAbortable } from "./process/AbortablePromise.js";
import * as commands from "./process/ExecFileOutput.js";
import { AnalysisCleanupLease } from "./resources/AnalysisCleanupLease.js";
import { CURRENT_ENTRYPOINT_PATH } from "./process/CurrentEntrypointPath.js";
import * as configurationFiles from "./application/ClientConfigurationFiles.js";
import { RegularFileCleanupFailure } from "./filesystem/OwnedRegularFile.js";

const readyDisplay = {
  ok: true,
  strategy: "direct",
  diagnostic: {
    component: "hopper_private_display",
    operation: "probe",
    reason: "ready",
    socket_directory: "/tmp/.X11-unix",
    socket_directory_mode: "1777",
    mount_read_only: false,
    effective_socket_directory_mode: "1777",
    effective_mount_read_only: false,
    wsl: false,
    strategy: "direct",
    fallback_reason: null,
    xvfb_stderr_bytes: 0,
    status: "ready",
    failure_code: null,
  },
} as const satisfies privateDisplay.LinuxPrivateDisplaySelection;

test.each([undefined, "controlled close refusal"])(
  "propagates runtime-probe cancellation through owned doctor cleanup: %s",
  async (cleanupFailure) => {
    const controller = new AbortController();
    const reason = { request: "cancel Python runtime inspection" };
    const display = vi
      .spyOn(privateDisplay, "selectLinuxPrivateDisplayStrategy")
      .mockResolvedValue(readyDisplay);
    const python = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockImplementation(async (_environment, signal) => {
        expect(signal?.aborted).toBe(false);
        controller.abort(reason);
        expect(signal?.reason).toBe(reason);
        return err(
          new pythonRuntime.LinuxHopperPythonError(
            "cancelled",
            "Controlled runtime cancellation",
            reason,
          ),
        );
      });
    const systemHost = createSystemDoctorHost({}, controller.signal);
    const close = vi.fn(async () => {
      await systemHost.close?.();
      return cleanupFailure;
    });
    try {
      const failure = await runDoctorOwned(
        undefined,
        createDoctorHostFixture({
          platform: "linux",
          configuredHopperPath: "/fixture/Hopper",
          signal: controller.signal,
          linuxDemoRuntimeCheck: systemHost.linuxDemoRuntimeCheck,
          close,
        }),
      ).then(
        () => undefined,
        (cause: unknown) => cause,
      );
      if (!(failure instanceof AnalysisError))
        throw new Error("Expected a doctor cancellation failure");
      const primary = failure.cleanupPrimary ?? failure;
      expect(primary).toBeInstanceOf(AnalysisCancelledError);
      expect(primary.cause).toBe(reason);
      expect(primary.diagnostics).toMatchObject({
        hopper_demo_runtime: {
          private_display: readyDisplay.diagnostic,
          embedded_python: { status: "unknown", reason: "cancelled" },
        },
      });
      expect(close).toHaveBeenCalledTimes(1);
      if (cleanupFailure === undefined) expect(failure).toBe(primary);
      else expect(failure.cleanupIncomplete).toBe(true);
    } finally {
      try {
        await systemHost.close?.();
      } finally {
        python.mockRestore();
        display.mockRestore();
      }
    }
  },
);

test("retains a failed display-probe owner until doctor closure confirms release", async () => {
  let released = false;
  const lease = new AnalysisCleanupLease(async () => {
    if (!released) throw new Error("Fixture probe remains owned");
  }, ["fixture-private-display-probe"]);
  const display = vi
    .spyOn(privateDisplay, "selectLinuxPrivateDisplayStrategy")
    .mockResolvedValue({
      ok: false,
      strategy: "unavailable",
      exitCode: 70,
      diagnostic: {
        ...readyDisplay.diagnostic,
        status: "error",
        failure_code: "private_display_unavailable",
        strategy: "unavailable",
        reason: "probe_timeout",
      },
      cleanup: {
        status: "pending",
        lease,
        reason: "Fixture probe remains owned",
      },
    });
  const host = createSystemDoctorHost({});
  try {
    const failure = await host.linuxDemoRuntimeCheck().then(
      () => undefined,
      (cause: unknown) => cause,
    );
    if (!(failure instanceof AnalysisError))
      throw new Error("Expected retained probe cleanup failure");
    expect(failure.cleanupIncomplete).toBe(true);
    expect(failure.cleanupResources).toEqual(["fixture-private-display-probe"]);
    await expect(host.close?.()).rejects.toMatchObject({
      cleanupIncomplete: true,
    });
    expect(failure.cleanupIncomplete).toBe(true);
    released = true;
    expect(await host.close?.()).toBeUndefined();
    expect(failure.cleanupIncomplete).toBe(false);
    expect(failure.cleanupResources).toEqual([]);
  } finally {
    released = true;
    await host.close?.();
    display.mockRestore();
  }
});

test.each(["unavailable", "unknown"] as const)(
  "does not report a healthy Hopper runtime when Python is %s",
  async (state) => {
    const display = vi
      .spyOn(privateDisplay, "selectLinuxPrivateDisplayStrategy")
      .mockResolvedValue(readyDisplay);
    const python = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockResolvedValue(
        state === "unavailable"
          ? ok({
              interpreter: "/usr/bin/python3",
              version: [3, 14],
              library: {
                status: "unavailable",
                path: "/usr/lib/libpython3.14.so.1.0",
                reason: "No such file",
              },
            })
          : err(
              new pythonRuntime.LinuxHopperPythonError(
                "query_failed",
                "Fixture query failed",
              ),
            ),
      );
    try {
      const check = await createSystemDoctorHost({}).linuxDemoRuntimeCheck?.();
      expect(check).toMatchObject({
        name: "hopper-demo-runtime",
        ok: false,
        classification:
          state === "unavailable" ? "missing_dependency" : "unknown",
        details: {
          private_display: readyDisplay.diagnostic,
          embedded_python: {
            scope: "system_interpreter",
            hopper_interpreter: "unknown",
            ...(state === "unavailable"
              ? { status: "observed", library: { status: "unavailable" } }
              : { status: "unknown", reason: "query_failed" }),
          },
        },
      });
      expect(check?.remediation).toContain(
        state === "unavailable"
          ? "rea setup --install-hopper"
          : "Retry rea doctor",
      );
    } finally {
      python.mockRestore();
      display.mockRestore();
    }
  },
);

test.each([true, false])(
  "interrupts the Hopper display readiness check when doctor is cancelled: cancel=%s",
  async (cancel) => {
    const controller = new AbortController();
    const reason = { request: "cancel doctor display check" };
    let enter!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const selected = vi
      .spyOn(privateDisplay, "selectLinuxPrivateDisplayStrategy")
      .mockImplementation(async (options) => {
        enter();
        await waitForAbortable(gate, options.signal);
        return readyDisplay;
      });
    const inspected = vi
      .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
      .mockImplementation(async (_environment, signal) =>
        signal?.aborted === true
          ? err(
              new pythonRuntime.LinuxHopperPythonError(
                "cancelled",
                "Fixture cancellation",
                signal.reason,
              ),
            )
          : ok({
              interpreter: "/usr/bin/python3",
              version: [3, 14],
              library: {
                status: "loadable",
                path: "/fixture/libpython.so",
              },
            }),
      );
    const system = createSystemDoctorHost({}, controller.signal);
    let settled = false;
    const pending = runDoctorOwned(
      undefined,
      createDoctorHostFixture({
        platform: "linux",
        configuredHopperPath: "/fixture/Hopper",
        signal: controller.signal,
        linuxDemoRuntimeCheck: system.linuxDemoRuntimeCheck,
        close: async () => {
          await system.close?.();
          return undefined;
        },
      }),
      { providers: ["hopper"] },
    )
      .then(
        (report) => ({ report, error: undefined }),
        (error: unknown) => ({ report: undefined, error }),
      )
      .finally(() => {
        settled = true;
      });
    await withVerifierCleanup(async () => {
      await awaitAcknowledgement(entered, pending, "display selection");
      expect(selected.mock.calls).toHaveLength(1);
      if (cancel) {
        controller.abort(reason);
        const result = await pending;
        const selectedSignal = selected.mock.calls[0]?.[0].signal;
        expect(selectedSignal?.aborted).toBe(true);
        expect(selectedSignal?.reason).toBe(reason);
        expect(inspected).not.toHaveBeenCalled();
        expect(result.error).toBeInstanceOf(AnalysisCancelledError);
        expect((result.error as Error).cause).toBe(reason);
      } else {
        expect(settled).toBe(false);
        expect(inspected).not.toHaveBeenCalled();
        release();
        const result = await pending;
        expect(result.error).toBeUndefined();
        expect(result.report?.checks).toContainEqual(
          expect.objectContaining({ name: "hopper-demo-runtime", ok: true }),
        );
      }
    }, [
      release,
      async () => {
        await pending;
      },
      async () => {
        await system.close?.();
      },
      () => inspected.mockRestore(),
      () => selected.mockRestore(),
    ]);
  },
);

test("joins display finalization before preserving a late cancellation", async () => {
  const controller = new AbortController();
  const reason = { phase: "display finalization" };
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let release!: () => void;
  const finalized = new Promise<void>((resolve) => {
    release = resolve;
  });
  const selected = vi
    .spyOn(privateDisplay, "selectLinuxPrivateDisplayStrategy")
    .mockImplementation(async () => {
      // Controlled selector finalization: cancellation must not detach this wait.
      enter();
      await finalized;
      return readyDisplay;
    });
  const inspected = vi
    .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
    .mockRejectedValue(
      new Error("Python inspection must not start after cancellation"),
    );
  const system = createSystemDoctorHost({}, controller.signal);
  let settled = false;
  const pending = system.linuxDemoRuntimeCheck!()
    .then(
      () => undefined,
      (error: unknown) => error,
    )
    .finally(() => {
      settled = true;
    });
  await withVerifierCleanup(async () => {
    await awaitAcknowledgement(entered, pending, "display finalization");
    controller.abort(reason);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(inspected).not.toHaveBeenCalled();
    release();
    const failure = await pending;
    expect(failure).toBeInstanceOf(AnalysisCancelledError);
    expect((failure as Error).cause).toBe(reason);
    expect(inspected).not.toHaveBeenCalled();
  }, [
    release,
    async () => {
      await pending;
    },
    async () => {
      await system.close?.();
    },
    () => inspected.mockRestore(),
    () => selected.mockRestore(),
  ]);
});

test("cancels Mastra Code's Git lookup and waits for the command to settle", async () => {
  const home = await createTestTempDirectory("rea-doctor-mastra-cancellation-");
  const controller = new AbortController();
  const reason = new Error("cancel client registration discovery");
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let stop!: () => void;
  const stopping = new Promise<void>((resolve) => {
    stop = resolve;
  });
  let release!: () => void;
  const commandClosed = new Promise<void>((resolve) => {
    release = resolve;
  });
  const git = vi
    .spyOn(commands, "execFileBytes")
    .mockImplementation(async (_command, _args, options) => {
      const signal = options?.signal;
      enter();
      await waitForAbortable(commandClosed, signal);
      if (signal?.aborted) {
        stop();
        await commandClosed;
        throw new commands.ExecFileOutputCancelledError(signal.reason);
      }
      return { stdout: Buffer.from(`${home}\n`), stderr: Buffer.alloc(0) };
    });
  const host = createSystemDoctorHost(
    { HOME: home, USERPROFILE: home },
    controller.signal,
  );
  let settled = false;
  const pending = host.clientRegistrations!(["mastracode"])
    .then(
      () => undefined,
      (error: unknown) => error,
    )
    .finally(() => {
      settled = true;
    });
  await withVerifierCleanup(async () => {
    await awaitAcknowledgement(entered, pending, "Mastra Code Git query");
    controller.abort(reason);
    expect(git.mock.calls[0]?.[2]?.signal?.reason).toBe(reason);
    await awaitAcknowledgement(stopping, pending, "Mastra Code Git shutdown");
    expect(settled).toBe(false);
    release();
    const cancellation = await pending;
    expect(cancellation).toBeInstanceOf(AnalysisCancelledError);
    expect(cancellation).toHaveProperty("cause", reason);
  }, [
    release,
    async () => {
      await pending;
    },
    async () => {
      await host.close?.();
    },
    () => git.mockRestore(),
  ]);
});

test("rejects a pre-aborted caller before the Hopper display check", async () => {
  const controller = new AbortController();
  controller.abort("pre-aborted");
  const runtime = vi.fn();
  await expect(
    runDoctorOwned(
      undefined,
      createDoctorHostFixture({
        platform: "linux",
        signal: controller.signal,
        linuxDemoRuntimeCheck: runtime,
      }),
    ),
  ).rejects.toBeInstanceOf(AnalysisCancelledError);
  expect(runtime).not.toHaveBeenCalled();
});

test("preserves both X11 and Python failures and their independent remediation", async () => {
  const display = vi
    .spyOn(privateDisplay, "selectLinuxPrivateDisplayStrategy")
    .mockResolvedValue({
      ok: false,
      strategy: "unavailable",
      exitCode: 80,
      diagnostic: {
        ...readyDisplay.diagnostic,
        status: "error",
        failure_code: "x11_socket_directory_unusable",
      },
    });
  const python = vi
    .spyOn(pythonRuntime, "inspectLinuxHopperPythonRuntime")
    .mockResolvedValue(
      ok({
        interpreter: "/usr/bin/python3",
        version: [3, 14],
        library: { status: "unknown", reason: "No INSTSONAME" },
      }),
    );
  try {
    const check = await createSystemDoctorHost({}).linuxDemoRuntimeCheck?.();
    expect(check).toMatchObject({
      ok: false,
      classification: "config_drift",
      details: {
        private_display: { failure_code: "x11_socket_directory_unusable" },
        embedded_python: { status: "observed", library: { status: "unknown" } },
      },
    });
    expect(check?.remediation).toContain("user and mount namespaces");
    expect(check?.remediation).toContain("shared-runtime configuration");
  } finally {
    python.mockRestore();
    display.mockRestore();
  }
});

const it = test.skipIf(process.platform === "win32");

it("exposes jadx through the doctor provider selector", () => {
  expect(DOCTOR_PROVIDER_IDS).toContain("jadx");
  expect(DOCTOR_PROVIDER_IDS).toContain("binwalk");
  expect(DOCTOR_PROVIDER_IDS).toContain("unblob");
});

it("keeps firmware diagnostics out of setup's engine selection", async () => {
  const host = createSystemDoctorHost(
    {},
    undefined,
    undefined,
    undefined,
    "all",
    {
      firmware: false,
    },
  );
  try {
    const inspections = await host.providerInspections?.([]);
    expect(inspections?.map(({ id }) => id)).toEqual([
      "ghidra",
      "ida",
      "jadx",
      "kuna",
    ]);
  } finally {
    await host.close?.();
  }
});

it("carries a validated REA_JADX_MCP_JAR into the provider registration environment", async () => {
  const root = await createTestTempDirectory("rea-jadx-registration-");
  const jar = join(root, "jadx-headless-mcp.jar");
  const javaHome = await createFakeJdk(root);
  await writeJadxJarInventory(jar);

  const host = createSystemDoctorHost({
    REA_JADX_MCP_JAR: jar,
    JAVA_HOME: javaHome,
  });
  const inspections = await host.providerInspections?.([]);
  expect(inspections?.map(({ id }) => id)).toContain("jadx");

  const environment = providerRegistrationEnvironment(inspections ?? []);
  expect(environment).toMatchObject({
    REA_JADX_MCP_JAR: await realpath(jar),
  });
});

it("omits REA_JADX_MCP_JAR from the provider registration environment when it is not configured", async () => {
  const host = createSystemDoctorHost({});
  const inspections = await host.providerInspections?.([]);

  const environment = providerRegistrationEnvironment(inspections ?? []);
  expect(environment).not.toHaveProperty("REA_JADX_MCP_JAR");
});

it.each(["budget-first", "readiness-first"] as const)(
  "shares one parsed IDA registration between timeout-budget and doctor projections (%s)",
  async (order) => {
    const root = await createTestTempDirectory("rea-ida-registration-fact-");
    const registration = join(root, "registration.json");
    await writeFile(
      registration,
      JSON.stringify({
        command: "fixture",
        protocol: "native",
        timeoutMs: 3210,
      }),
    );
    const host = createSystemDoctorHost({ REA_IDA_MCP_CONFIG: registration });
    const checkBudget = async () => {
      expect(
        await host.resolveProviderRequestBudget?.("ida", {
          REA_IDA_MCP_CONFIG: registration,
        }),
      ).toEqual(ok(3210));
    };
    const checkReadiness = async () => {
      const inspections = await host.providerInspections?.([]);
      expect(inspections?.find(({ id }) => id === "ida")).toMatchObject({
        configured: true,
        available: true,
        checks: [{ name: "registration", ok: true }],
      });
    };
    try {
      const [first, second] =
        order === "budget-first"
          ? ([checkBudget, checkReadiness] as const)
          : ([checkReadiness, checkBudget] as const);
      await first();
      await writeFile(registration, "not JSON anymore");
      await second();
    } finally {
      await host.close?.();
    }
  },
);

it("carries a validated REA_KUNA_COMMAND into the provider registration environment", async () => {
  expect(DOCTOR_PROVIDER_IDS).toContain("kuna");
  const root = await createTestTempDirectory("rea-kuna-registration-");
  const kuna = join(root, "kuna");
  await writeFile(kuna, "#!/bin/sh\nprintf 'kuna 1.833\\n'\n", { mode: 0o700 });

  const inspections = await createSystemDoctorHost({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: join(root, "cache"),
  }).providerInspections?.([]);

  expect(inspections?.find(({ id }) => id === "kuna")).toMatchObject({
    available: true,
    providerVersion: "1.833",
  });
  expect(providerRegistrationEnvironment(inspections ?? [])).toMatchObject({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: join(root, "cache"),
  });
});

it("does not save inherited cache defaults into a Kuna registration", async () => {
  const root = await createTestTempDirectory("rea-kuna-inherited-");
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  const kuna = join(root, "kuna");
  await writeFile(kuna, "#!/bin/sh\nprintf 'kuna 1.833\\n'\n", { mode: 0o700 });

  const inspections = await createSystemDoctorHost({
    HOME: home,
    XDG_CACHE_HOME: join(root, "xdg"),
    REA_KUNA_COMMAND: kuna,
  }).providerInspections?.([]);

  const environment = providerRegistrationEnvironment(inspections ?? []);
  expect(environment).toMatchObject({ REA_KUNA_COMMAND: kuna });
  expect(environment).not.toHaveProperty("HOME");
  expect(environment).not.toHaveProperty("XDG_CACHE_HOME");
});

test.each([false, true])(
  "retains failed firmware cleanup through host closure after cancellation=%s",
  async (cancelled) => {
    const controller = new AbortController();
    const reason = new Error("cancel firmware inspection");
    const inspect = vi
      .spyOn(FirmwareDoctor.prototype, "inspect")
      .mockImplementation(async function (this: FirmwareDoctor) {
        if (cancelled) {
          controller.abort(reason);
          throw new AnalysisCancelledError("doctor", { cause: reason });
        }
        return [];
      });
    const pending = vi
      .spyOn(FirmwareDoctor.prototype, "hasPendingCleanup", "get")
      .mockReturnValue(true);
    const close = vi
      .spyOn(FirmwareDoctor.prototype, "close")
      .mockResolvedValueOnce("controlled firmware cleanup failure")
      .mockResolvedValue(undefined);
    const host = createSystemDoctorHost({}, controller.signal);
    try {
      if (cancelled)
        await expect(host.providerInspections?.([])).rejects.toMatchObject({
          cause: reason,
        });
      else await host.providerInspections?.([]);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(close).not.toHaveBeenCalled();
      await expect(host.close?.()).rejects.toMatchObject({
        cleanupResources: ["firmware-doctor"],
      });
      expect(await host.close?.()).toBeUndefined();
      expect(close).toHaveBeenCalledTimes(2);
    } finally {
      await host.close?.();
      inspect.mockRestore();
      pending.mockRestore();
      close.mockRestore();
    }
  },
);

test.each([false, true])(
  "admits firmware only after earlier provider cleanup succeeds: %s",
  async (cleanupSucceeds) => {
    let denied = !cleanupSucceeds;
    const events: string[] = [];
    const close = vi.fn(async () => {
      events.push("kuna-cleanup");
      if (denied) throw new Error("controlled Kuna cleanup refusal");
    });
    const kuna = vi
      .spyOn(kunaDoctor, "inspectKunaProvider")
      .mockImplementation(
        async (_environment, _platform, { resourceScope }) => {
          resourceScope.retain({ close }, "kuna-retained-child");
          return {
            id: "kuna",
            configured: true,
            available: false,
            providerVersion: null,
            registrationEnvironment: {},
            checks: [],
          };
        },
      );
    const firmware = vi
      .spyOn(FirmwareDoctor.prototype, "inspect")
      .mockImplementation(async () => {
        events.push("firmware-inspect");
        return [];
      });
    const host = createSystemDoctorHost({});
    try {
      if (cleanupSucceeds) {
        await host.providerInspections?.([]);
        expect(events).toEqual(["kuna-cleanup", "firmware-inspect"]);
      } else {
        await expect(host.providerInspections?.([])).rejects.toMatchObject({
          cleanupIncomplete: true,
          cleanupResources: ["kuna-retained-child"],
        });
        expect(firmware).not.toHaveBeenCalled();
        expect(events).toEqual(["kuna-cleanup"]);
      }
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      denied = false;
      await host.close?.();
      kuna.mockRestore();
      firmware.mockRestore();
    }
  },
);
const opencodeRegistration = (
  home: string,
  environment: Readonly<Record<string, string>>,
): Promise<void> => {
  const directory = join(home, ".config/opencode");
  return mkdir(directory, { recursive: true }).then(() =>
    writeFile(
      join(directory, "opencode.json"),
      JSON.stringify({
        mcp: {
          rea: {
            type: "local",
            command: [process.execPath, CURRENT_ENTRYPOINT_PATH, "mcp"],
            enabled: true,
            environment,
          },
        },
      }),
    ),
  );
};

test("probes the selected client's registration environment instead of the terminal's", async () => {
  const home = await createTestTempDirectory("rea-opencode-doctor-env-");
  await opencodeRegistration(home, {
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
    REA_JADX_MCP_JAR: "/opt/jadx.jar",
  });
  const host = createSystemDoctorHost({ HOME: home });
  try {
    const inspections = await host.providerInspections?.(["opencode"]);
    expect(inspections?.find(({ id }) => id === "ghidra")?.configured).toBe(
      true,
    );
    expect(inspections?.find(({ id }) => id === "jadx")?.configured).toBe(true);
  } finally {
    await host.close?.();
  }
});

test("shares one selected registration snapshot across groups and refreshes the next call", async () => {
  const home = await createTestTempDirectory(
    "rea-doctor-registration-snapshot-",
  );
  await opencodeRegistration(home, { GHIDRA_INSTALL_DIR: "/selected/ghidra" });
  const read = vi.spyOn(
    configurationFiles,
    "readEffectiveClientRegistrationConfiguration",
  );
  const observed: Readonly<NodeJS.ProcessEnv>[] = [];
  const inspect = vi
    .spyOn(FirmwareDoctor.prototype, "inspect")
    .mockImplementation(async function (this: FirmwareDoctor) {
      observed.push(this.environment);
      return [
        {
          id: "binwalk",
          configured: this.environment.REA_BINWALK_COMMAND !== undefined,
          available: false,
          providerVersion: null,
          registrationEnvironment: {},
          checks: [],
        },
      ];
    });
  const host = createSystemDoctorHost({ HOME: home });
  try {
    const first = await host.providerInspections?.(["opencode"]);
    expect(first?.find(({ id }) => id === "ghidra")?.configured).toBe(true);
    expect(first?.find(({ id }) => id === "binwalk")?.configured).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    await opencodeRegistration(home, {
      REA_BINWALK_COMMAND: "/selected/binwalk",
    });
    const second = await host.providerInspections?.(["opencode"]);
    expect(second?.find(({ id }) => id === "ghidra")?.configured).toBe(false);
    expect(second?.find(({ id }) => id === "binwalk")?.configured).toBe(true);
    expect(observed[1]?.REA_BINWALK_COMMAND).toBe("/selected/binwalk");
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    inspect.mockRestore();
    read.mockRestore();
    await host.close?.();
  }
});

test
  .skipIf(process.platform !== "linux")
  .each([
    "REA_BINWALK_COMMAND",
    "REA_FIRMWARE_PRLIMIT_COMMAND",
    "REA_PROCESS_TABLE_MAX_BYTES",
  ])(
  "keeps the selected client's unresolved %s out of firmware probes",
  async (setting) => {
    const home = await createTestTempDirectory(
      "rea-doctor-firmware-expression-",
    );
    await mkdir(join(home, ".dsh"), { recursive: true });
    await writeFile(
      join(home, ".dsh/cordis.patch.yml"),
      [
        "- insert:",
        "    - id: rea-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: rea",
        "        transport: stdio",
        "        command: rea",
        "        args: [mcp]",
        "        env:",
        `          ${setting}: !!js caller.value`,
        "",
      ].join("\n"),
    );
    const host = createSystemDoctorHost({
      HOME: home,
      REA_BINWALK_COMMAND: "/terminal/binwalk",
    });
    try {
      const inspections = await host.providerInspections?.(["dsh"]);
      expect(inspections?.find(({ id }) => id === "binwalk")).toMatchObject({
        configured: setting === "REA_BINWALK_COMMAND" ? null : true,
        available: null,
        checks: [
          {
            code: "registration_environment_unknown",
            classification: "unknown",
          },
        ],
      });
      expect(inspections?.find(({ id }) => id === "unblob")).toMatchObject({
        configured: false,
        available: false,
      });
    } finally {
      await host.close?.();
    }
  },
);

test("keeps selected-client admission cancellation typed with its original reason", async () => {
  const controller = new AbortController();
  const reason = { request: "cancel before reading registration" };
  controller.abort(reason);
  const read = vi.spyOn(
    configurationFiles,
    "readEffectiveClientRegistrationConfiguration",
  );
  const host = createSystemDoctorHost({}, controller.signal);
  try {
    await expect(
      host.providerInspections?.(["opencode"]),
    ).rejects.toMatchObject({
      _tag: "AnalysisCancelledError",
      cause: reason,
      diagnostics: {
        provider_inspections: [],
        provider_inspection_groups: { completed: 0, total: 2 },
      },
    });
    expect(read).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    await host.close?.();
  }
});

test.each(["native", "legacy user alias"] as const)(
  "reports %s project provider settings without admitting them for probes",
  async (layout) => {
    const home = await createTestTempDirectory("rea-doctor-project-settings-");
    const project = join(home, "project");
    const direct = join(project, "opencode.json");
    await mkdir(project);
    const launcher = {
      type: "local",
      command: [process.execPath, CURRENT_ENTRYPOINT_PATH, "mcp"],
    };
    const setting = {
      REA_KUNA_COMMAND: join(project, "unavailable-provider"),
    };
    if (layout === "legacy user alias") {
      await writeFile(direct, JSON.stringify({ mcp: { rea: launcher } }));
      await writeFile(
        join(home, "opencode.json"),
        JSON.stringify({ mcp: { rea: { ...launcher, environment: setting } } }),
      );
    } else {
      await writeFile(
        direct,
        JSON.stringify({
          mcp: { servers: { rea: { ...launcher, environment: setting } } },
        }),
      );
    }
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(project);
    const firmwareInspect = vi.spyOn(FirmwareDoctor.prototype, "inspect");
    const host = createSystemDoctorHost({
      HOME: home,
      USERPROFILE: home,
      ...(layout === "legacy user alias" ? { OPENCODE_CONFIG: direct } : {}),
    });
    try {
      const inspections = await host.providerInspections?.(["opencode"]);
      expect(firmwareInspect).not.toHaveBeenCalled();
      for (const provider of ["kuna", "binwalk", "unblob"])
        expect(inspections?.find(({ id }) => id === provider)).toMatchObject({
          configured: null,
          available: null,
          registrationEnvironment: {},
          checks: [
            expect.objectContaining({
              classification: "unknown",
              code: "project_provider_settings_unapproved",
            }),
          ],
        });
    } finally {
      firmwareInspect.mockRestore();
      cwd.mockRestore();
      await host.close?.();
    }
  },
);

test("keeps reading this terminal when no client is selected", async () => {
  const home = await createTestTempDirectory("rea-opencode-doctor-ambient-");
  await opencodeRegistration(home, { GHIDRA_INSTALL_DIR: "/opt/ghidra" });
  const host = createSystemDoctorHost({ HOME: home });
  try {
    const inspections = await host.providerInspections?.([]);
    expect(inspections?.find(({ id }) => id === "ghidra")?.configured).toBe(
      false,
    );
  } finally {
    await host.close?.();
  }
});

test("keeps a selected client without a registration on the setup's settings", async () => {
  const home = await createTestTempDirectory(
    "rea-opencode-doctor-unregistered-",
  );
  const host = createSystemDoctorHost({
    HOME: home,
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
  });
  try {
    const inspections = await host.providerInspections?.(["opencode"]);
    expect(inspections?.find(({ id }) => id === "ghidra")?.configured).toBe(
      true,
    );
  } finally {
    await host.close?.();
  }
});

test("decides whether an unresolved setting is one the probe actually reads", () => {
  // JADX resolves Java from an explicit JAVA_HOME, so a PATH it never consults
  // must not make the whole provider unknown.
  expect(
    settingAffectsProbe("jadx", "PATH", { JAVA_HOME: "/opt/java" }, "linux"),
  ).toBe(false);
  expect(settingAffectsProbe("jadx", "PATH", {}, "linux")).toBe(true);
  // Only Windows refuses an existing Ghidra project.
  expect(
    settingAffectsProbe("ghidra", "REA_GHIDRA_PROJECT_PATH", {}, "darwin"),
  ).toBe(false);
  expect(
    settingAffectsProbe("ghidra", "REA_GHIDRA_PROJECT_PATH", {}, "win32"),
  ).toBe(true);
  expect(
    settingAffectsProbe(
      "jadx",
      "JAVA_HOME",
      { JAVA_HOME: "/opt/java" },
      "linux",
    ),
  ).toBe(true);
  // Ghidra still looks either the install directory or the JDK up on PATH.
  expect(
    settingAffectsProbe(
      "ghidra",
      "PATH",
      { GHIDRA_INSTALL_DIR: "/opt/ghidra" },
      "linux",
    ),
  ).toBe(true);
  expect(
    settingAffectsProbe(
      "ghidra",
      "PATH",
      { GHIDRA_INSTALL_DIR: "/opt/ghidra", JAVA_HOME: "/opt/java" },
      "linux",
    ),
  ).toBe(false);
  // Kuna's cache root falls back to XDG_CACHE_HOME off Darwin and to HOME.
  expect(settingAffectsProbe("kuna", "XDG_CACHE_HOME", {}, "linux")).toBe(true);
  expect(settingAffectsProbe("kuna", "XDG_CACHE_HOME", {}, "darwin")).toBe(
    false,
  );
  expect(
    settingAffectsProbe(
      "kuna",
      "HOME",
      { REA_KUNA_CACHE_DIR: "/opt/cache" },
      "linux",
    ),
  ).toBe(false);
  // Only cache-location defaults are decided by a literal cache directory; an
  // unresolved command or timeout still leaves the probe's answer unknown.
  expect(
    settingAffectsProbe(
      "kuna",
      "REA_KUNA_COMMAND",
      { REA_KUNA_CACHE_DIR: "/opt/cache" },
      "linux",
    ),
  ).toBe(true);
  expect(
    settingAffectsProbe(
      "kuna",
      "REA_KUNA_JOBS",
      { REA_KUNA_CACHE_DIR: "/opt/cache" },
      "linux",
    ),
  ).toBe(true);
});

test("lets a selected client keep the terminal settings its registration omits", async () => {
  const home = await createTestTempDirectory("rea-opencode-doctor-overlay-");
  await opencodeRegistration(home, { REA_JADX_MCP_JAR: "/opt/jadx.jar" });
  const host = createSystemDoctorHost({
    HOME: home,
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
  });
  try {
    const inspections = await host.providerInspections?.(["opencode"]);
    expect(inspections?.find(({ id }) => id === "ghidra")?.configured).toBe(
      true,
    );
    expect(inspections?.find(({ id }) => id === "jadx")?.configured).toBe(true);
  } finally {
    await host.close?.();
  }
});

test("does not fill a registration's unresolvable expression from the terminal", async () => {
  const home = await createTestTempDirectory("rea-dsh-doctor-expression-");
  // Harness keeps a Cordis expression in the patch, so this process cannot
  // know what the client passes on; the terminal is not that value.
  await mkdir(join(home, ".dsh"), { recursive: true });
  await writeFile(
    join(home, ".dsh/cordis.patch.yml"),
    [
      "- insert:",
      "    - id: rea-mcp",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      "        serverName: rea",
      "        transport: stdio",
      "        command: rea",
      "        args: [mcp]",
      "        env:",
      "          GHIDRA_INSTALL_DIR: !!js caller.ghidra",
      "          REA_JADX_MCP_JAR: /opt/jadx.jar",
      "",
    ].join("\n"),
    { flag: "w" },
  );
  const host = createSystemDoctorHost({
    HOME: home,
    GHIDRA_INSTALL_DIR: "/opt/ghidra",
  });
  try {
    const inspections = await host.providerInspections?.(["dsh"]);
    expect(inspections?.find(({ id }) => id === "ghidra")).toMatchObject({
      configured: null,
      available: null,
      checks: [expect.objectContaining({ classification: "unknown" })],
    });
    expect(inspections?.find(({ id }) => id === "jadx")?.configured).toBe(true);
  } finally {
    await host.close?.();
  }
});

test("keeps a Qwen registration's variable expression out of the probe", async () => {
  const home = await createTestTempDirectory("rea-qwen-doctor-expression-");
  // Qwen expands $VAR and ${VAR} from the environment it runs with, so a
  // recorded ${PATH} is not the terminal PATH this process sees.
  await mkdir(join(home, ".qwen"), { recursive: true });
  await writeFile(
    join(home, ".qwen/settings.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: "rea",
          args: ["mcp"],
          env: { PATH: "${PATH}:/opt/jdk/bin" },
        },
      },
    }),
    { flag: "w" },
  );
  const host = createSystemDoctorHost({
    HOME: home,
    PATH: "/usr/bin:/bin",
  });
  try {
    const inspections = await host.providerInspections?.(["qwen_code"]);
    expect(inspections?.find(({ id }) => id === "jadx")?.checks).toEqual([
      expect.objectContaining({
        code: "registration_environment_unknown",
        classification: "unknown",
        detail: expect.stringContaining("PATH"),
      }),
    ]);
  } finally {
    await host.close?.();
  }
});

test.each([["win32"], ["linux"]] as const)(
  "folds a registration's spelling into the names a provider check reads: platform=%s",
  (platform) => {
    const settings = selectedProviderSettings(
      {
        environment: {
          ghidra_install_dir: "/opt/ghidra",
          rea_jadx_mcp_jar: "/opt/jadx.jar",
        },
        unresolved: new Set(["rea_ghidra_startup_timeout_ms"]),
      },
      {
        GHIDRA_INSTALL_DIR: "/terminal/ghidra",
        REA_JADX_MCP_JAR: "/terminal/jadx.jar",
        REA_GHIDRA_STARTUP_TIMEOUT_MS: "60000",
        OTHER: "kept",
      },
      platform,
    );
    if (platform === "win32") {
      expect(settings).toEqual({
        GHIDRA_INSTALL_DIR: "/opt/ghidra",
        REA_JADX_MCP_JAR: "/opt/jadx.jar",
        OTHER: "kept",
      });
    } else {
      // POSIX names are case-sensitive: the lowercase registration keys are
      // separate settings and the terminal's uppercase ones survive.
      expect(settings).toEqual({
        GHIDRA_INSTALL_DIR: "/terminal/ghidra",
        REA_JADX_MCP_JAR: "/terminal/jadx.jar",
        ghidra_install_dir: "/opt/ghidra",
        rea_ghidra_startup_timeout_ms: undefined,
        rea_jadx_mcp_jar: "/opt/jadx.jar",
        REA_GHIDRA_STARTUP_TIMEOUT_MS: "60000",
        OTHER: "kept",
      });
    }
  },
);

test("retains a failed registration-file close returned as a read error", async () => {
  const home = await createTestTempDirectory("rea-doctor-registration-close-");
  const close = vi.fn().mockResolvedValue(undefined);
  const path = join(home, ".config/opencode/opencode.json");
  const failure = new RegularFileCleanupFailure({
    path,
    owner: { close } as never,
    outcome: { kind: "failed", cause: new Error("read failed") },
    cleanupCause: new Error("close failed"),
  });
  const read = vi
    .spyOn(configurationFiles, "readEffectiveClientRegistrationConfiguration")
    .mockResolvedValue(
      err({
        kind: "unreadable",
        path,
        detail: "unreadable",
        cleanupFailure: failure,
      }),
    );
  const host = createSystemDoctorHost({ HOME: home });
  try {
    await host.providerInspections?.(["opencode"]);
    await host.close?.();
    expect(close).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
    await host.close?.();
  }
});

test("retries a retained registration-file close after a failed retry", async () => {
  const home = await createTestTempDirectory(
    "rea-doctor-registration-close-retry-",
  );
  const close = vi
    .fn()
    .mockRejectedValueOnce(new Error("close still failed"))
    .mockResolvedValue(undefined);
  const path = join(home, ".config/opencode/opencode.json");
  const failure = new RegularFileCleanupFailure({
    path,
    owner: { close } as never,
    outcome: { kind: "failed", cause: new Error("read failed") },
    cleanupCause: new Error("close failed"),
  });
  const read = vi
    .spyOn(configurationFiles, "readEffectiveClientRegistrationConfiguration")
    .mockResolvedValue(
      err({
        kind: "unreadable",
        path,
        detail: "unreadable",
        cleanupFailure: failure,
      }),
    );
  const host = createSystemDoctorHost({ HOME: home });
  try {
    await host.providerInspections?.(["opencode"]).catch(() => undefined);
    await host.close?.().catch(() => undefined);
    await host.close?.();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
    await host.close?.();
  }
});

test("scopes local provider readiness independently of manual registration status", async () => {
  const home = await createTestTempDirectory("rea-doctor-registration-scope-");
  const hopper = join(home, "hopper");
  await writeFile(hopper, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await mkdir(join(home, ".grokbot"));
  await mkdir(join(home, ".config/opencode"), { recursive: true });
  await writeFile(join(home, ".config/opencode/opencode.json"), "not JSON");
  const doctorHost = () =>
    createSystemDoctorHost(
      {
        HOME: home,
        HOPPER_LAUNCHER_PATH: hopper,
        GHIDRA_INSTALL_DIR: "/opt/ghidra",
      },
      undefined,
      { platform: "darwin", architecture: "arm64" },
    );
  const terminal = await runDoctorOwned(undefined, doctorHost());
  const manual = await runDoctorOwned(undefined, doctorHost(), {
    clients: ["grok_bot"],
  });
  expect(terminal.hopperPath).toBe(hopper);
  expect(manual.hopperPath).toBe(hopper);
  expect(manual.scope_checks).toContainEqual(
    expect.objectContaining({
      name: "registration:grok_bot",
      ok: false,
      remediation: expect.stringContaining("hosted computer"),
    }),
  );

  const malformed = await runDoctorOwned(undefined, doctorHost(), {
    clients: ["opencode"],
    providers: ["ghidra"],
  });
  expect(malformed.hopperPath).toBeUndefined();
  expect(malformed.checks).toContainEqual(
    expect.objectContaining({
      name: "hopper",
      ok: false,
      classification: "unknown",
    }),
  );
  expect(
    malformed.providerInspections?.find(({ id }) => id === "ghidra"),
  ).toMatchObject({
    configured: null,
    available: null,
    checks: [expect.objectContaining({ classification: "unknown" })],
  });
  expect(malformed.scope_checks).toContainEqual(
    expect.objectContaining({
      name: "ghidra",
      ok: false,
      classification: "unknown",
    }),
  );
  expect(malformed.scope_checks).not.toContainEqual(
    expect.objectContaining({
      name: "provider:ghidra",
      classification: "missing_analysis_engine",
    }),
  );
});

test("keeps a known provider configuration when only its Java setting is unresolved", async () => {
  const home = await createTestTempDirectory("rea-dsh-doctor-partial-");
  await mkdir(join(home, ".dsh"), { recursive: true });
  await writeFile(
    join(home, ".dsh/cordis.patch.yml"),
    [
      "- insert:",
      "    - id: rea-mcp",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      "        serverName: rea",
      "        transport: stdio",
      "        command: rea",
      "        args: [mcp]",
      "        env:",
      "          GHIDRA_INSTALL_DIR: /opt/ghidra",
      "          JAVA_HOME: !!js caller.java",
      "",
    ].join("\n"),
  );
  const host = createSystemDoctorHost({
    HOME: home,
    JAVA_HOME: "/terminal/java",
  });
  try {
    const inspections = await host.providerInspections?.(["dsh"]);
    expect(inspections?.find(({ id }) => id === "ghidra")).toMatchObject({
      configured: true,
      available: null,
      checks: [expect.objectContaining({ classification: "unknown" })],
    });
  } finally {
    await host.close?.();
  }
});

test.each([
  {
    kind: "discovery needs HOME",
    homeUnknown: true,
    available: "fallback",
    classification: "unknown",
    timeout: { inherited: "0", classification: "config_drift" },
  },
  {
    kind: "discovery needs USERPROFILE",
    homeUnknown: false,
    available: "fallback",
    classification: "unknown",
  },
  {
    kind: "literal HOME wins over unknown USERPROFILE",
    homeUnknown: false,
    available: "literal",
    classification: "healthy",
  },
  {
    kind: "system launcher wins before HOME is needed",
    homeUnknown: true,
    available: "system",
    classification: "healthy",
    timeout: {
      value: "!!js caller.timeout",
      inherited: "120000",
      classification: "unknown",
    },
  },
  {
    kind: "explicit launcher bypasses HOME discovery",
    homeUnknown: true,
    available: "explicit",
    classification: "healthy",
    timeout: {
      value: '"120000"',
      inherited: "0",
      classification: "healthy",
    },
  },
])(
  "keeps Hopper selection exact when $kind",
  async ({ homeUnknown, available, classification, timeout }) => {
    const home = await createTestTempDirectory("rea-dsh-hopper-home-");
    const explicit = join(home, "explicit-hopper");
    const literalHome = join(home, "client-home");
    const fallbackHome = join(home, "fallback-home");
    const userLauncher = (account: string) =>
      join(
        account,
        "Applications",
        "Hopper Disassembler.app",
        "Contents",
        "MacOS",
        "hopper",
      );
    const found =
      available === "system"
        ? MAC_HOPPER_SYSTEM_LAUNCHER
        : available === "explicit"
          ? explicit
          : userLauncher(available === "literal" ? literalHome : fallbackHome);
    await mkdir(join(home, ".dsh"));
    await writeFile(
      join(home, ".dsh", "cordis.patch.yml"),
      [
        "- insert:",
        "    - id: rea-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: rea",
        "        transport: stdio",
        "        command: rea",
        "        args: [mcp]",
        "        env:",
        `          XDG_CONFIG_HOME: ${JSON.stringify(join(home, "config"))}`,
        ...(homeUnknown
          ? [
              "          HOME: !!js caller.home",
              `          USERPROFILE: ${JSON.stringify(fallbackHome)}`,
            ]
          : [
              `          HOME: ${JSON.stringify(available === "literal" ? literalHome : "")}`,
              "          USERPROFILE: !!js caller.profile",
            ]),
        ...(available === "explicit"
          ? [`          HOPPER_LAUNCHER_PATH: ${JSON.stringify(explicit)}`]
          : []),
        ...(timeout?.value === undefined
          ? []
          : [`          REA_HOPPER_STARTUP_TIMEOUT_MS: ${timeout.value}`]),
      ].join("\n"),
    );
    const host = createSystemDoctorHost(
      {
        HOME: home,
        USERPROFILE: fallbackHome,
        REA_HOPPER_STARTUP_TIMEOUT_MS: timeout?.inherited,
      },
      undefined,
      { platform: "darwin", architecture: "arm64" },
    );
    const report = await runDoctor(
      undefined,
      {
        ...host,
        async forProviderDiagnostics(clients) {
          const selected = await host.forProviderDiagnostics!(clients);
          return {
            ...selected,
            host: {
              ...selected.host,
              executable: async (path) => path === found,
              manualHopperPaths: async () => [],
              brewHopperPath: async () => undefined,
            },
          };
        },
      },
      { clients: ["dsh"], providers: ["hopper"] },
    );
    expect(report.checks.find(({ name }) => name === "hopper")).toMatchObject({
      classification,
      detail:
        classification === "healthy"
          ? found
          : expect.stringContaining(homeUnknown ? "HOME" : "USERPROFILE"),
    });
    expect(report.hopperPath).toBe(
      classification === "healthy" ? found : undefined,
    );
    expect(
      scopeChecksOf(report).filter(
        ({ name }) => name === "hopper-startup-timeout",
      ),
    ).toEqual(
      timeout === undefined
        ? []
        : [
            expect.objectContaining({
              ok: timeout.classification === "healthy",
              classification: timeout.classification,
              detail: expect.stringContaining("REA_HOPPER_STARTUP_TIMEOUT_MS"),
            }),
          ],
    );
  },
);

test("keeps a Qwen PATH expression unresolved for provider readiness", async () => {
  const home = await createTestTempDirectory("rea-qwen-doctor-path-");
  const javaHome = await createFakeJdk(home);
  const jar = join(home, "jadx.jar");
  await writeJadxJarInventory(jar);
  await mkdir(join(home, ".qwen"), { recursive: true });
  await writeFile(
    join(home, ".qwen/settings.json"),
    JSON.stringify({
      mcpServers: {
        rea: {
          command: "node",
          args: ["rea"],
          env: { PATH: "${PATH}", REA_JADX_MCP_JAR: jar },
        },
      },
    }),
  );
  const host = createSystemDoctorHost({
    HOME: home,
    PATH: join(javaHome, "bin"),
  });
  try {
    const inspections = await host.providerInspections?.(["qwen_code"]);
    expect(inspections?.find(({ id }) => id === "jadx")).toMatchObject({
      configured: true,
      available: null,
      checks: [expect.objectContaining({ classification: "unknown" })],
    });
  } finally {
    await host.close?.();
  }
});

it.each(["REA_KUNA_COMMAND", "REA_KUNA_JOBS", "USERPROFILE"] as const)(
  "keeps unresolved %s unknown when it affects Kuna readiness",
  async (unknown) => {
    const home = await createTestTempDirectory("rea-dsh-kuna-unknown-");
    const kuna = join(home, "kuna");
    await writeFile(kuna, "#!/bin/sh\nprintf 'kuna 1.833\\n'\n", {
      mode: 0o700,
    });
    await mkdir(join(home, ".dsh"), { recursive: true });
    await writeFile(
      join(home, ".dsh/cordis.patch.yml"),
      [
        "- insert:",
        "    - id: rea-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: rea",
        "        transport: stdio",
        "        command: rea",
        "        args: [mcp]",
        "        env:",
        ...(unknown === "USERPROFILE"
          ? ["          HOME: ''", "          USERPROFILE: !!js caller.home"]
          : [`          REA_KUNA_CACHE_DIR: ${join(home, "cache")}`]),
        `          REA_KUNA_COMMAND: ${unknown === "REA_KUNA_COMMAND" ? "!!js caller.command" : kuna}`,
        ...(unknown === "REA_KUNA_JOBS"
          ? ["          REA_KUNA_JOBS: !!js caller.jobs"]
          : []),
        "",
      ].join("\n"),
    );
    const host = createSystemDoctorHost({ HOME: home });
    try {
      const inspections = await host.providerInspections?.(["dsh"]);
      expect(inspections?.find(({ id }) => id === "kuna")).toMatchObject({
        configured: unknown === "REA_KUNA_COMMAND" ? null : true,
        available: null,
        checks: [expect.objectContaining({ classification: "unknown" })],
      });
    } finally {
      await host.close?.();
    }
  },
);

it.each([
  { platform: "linux", absoluteCache: true, available: true },
  { platform: "linux", absoluteCache: false, available: null },
  { platform: "darwin", absoluteCache: true, available: null },
] as const)(
  "checks the selected Kuna cache on $platform with absolute cache=$absoluteCache",
  async ({ platform, absoluteCache, available }) => {
    const home = await createTestTempDirectory("rea-dsh-kuna-cache-");
    const command = join(home, "kuna");
    const cache = join(home, "cache");
    await writeFile(command, "#!/bin/sh\nprintf 'kuna 1.833\\n'\n", {
      mode: 0o700,
    });
    await mkdir(join(home, ".dsh"));
    await writeFile(
      join(home, ".dsh/cordis.patch.yml"),
      [
        "- insert:",
        "    - id: rea-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: rea",
        "        transport: stdio",
        "        command: rea",
        "        args: [mcp]",
        "        env:",
        "          HOME: !!js caller.home",
        `          XDG_CONFIG_HOME: ${JSON.stringify(join(home, "config"))}`,
        `          XDG_CACHE_HOME: ${JSON.stringify(absoluteCache ? cache : "relative")}`,
        `          REA_KUNA_COMMAND: ${JSON.stringify(command)}`,
      ].join("\n"),
    );
    const host = createSystemDoctorHost({ HOME: home }, undefined, {
      platform,
      architecture: "x64",
    });
    try {
      const inspections = await host.providerInspections?.(["dsh"]);
      const inspection = inspections?.find(({ id }) => id === "kuna");
      expect(inspection).toMatchObject({ configured: true, available });
      if (available)
        expect(inspection?.checks).toContainEqual(
          expect.objectContaining({
            name: "cache",
            ok: true,
            details: expect.objectContaining({
              cache_root: join(cache, "rea", "kuna"),
            }),
          }),
        );
      else
        expect(inspection?.checks).toContainEqual(
          expect.objectContaining({
            classification: "unknown",
            detail: expect.stringContaining("HOME"),
          }),
        );
    } finally {
      await host.close?.();
    }
  },
);

it("probes Kuna when only the unused client PATH is unresolved", async () => {
  const home = await createTestTempDirectory("rea-dsh-doctor-kuna-path-");
  const kuna = join(home, "kuna");
  await writeFile(kuna, "#!/bin/sh\nprintf 'kuna 1.833\\n'\n", { mode: 0o700 });
  await mkdir(join(home, ".dsh"), { recursive: true });
  await writeFile(
    join(home, ".dsh/cordis.patch.yml"),
    [
      "- insert:",
      "    - id: rea-mcp",
      '      name: "@deepseek-ai/dsh-mcp-client"',
      "      config:",
      "        serverName: rea",
      "        transport: stdio",
      "        command: rea",
      "        args: [mcp]",
      "        env:",
      "          PATH: !!js caller.path",
      `          REA_KUNA_COMMAND: ${JSON.stringify(kuna)}`,
      `          REA_KUNA_CACHE_DIR: ${JSON.stringify(join(home, "cache"))}`,
      "",
    ].join("\n"),
  );
  const host = createSystemDoctorHost({ HOME: home });
  try {
    const inspections = await host.providerInspections?.(["dsh"]);
    expect(inspections?.find(({ id }) => id === "kuna")).toMatchObject({
      configured: true,
      available: true,
      providerVersion: "1.833",
    });
  } finally {
    await host.close?.();
  }
});

test.skipIf(process.platform !== "win32")(
  "reports Kuna's Windows limitation when the client PATH is unresolved",
  async () => {
    const home = await createTestTempDirectory("rea-dsh-doctor-kuna-windows-");
    await mkdir(join(home, ".dsh"), { recursive: true });
    await writeFile(
      join(home, ".dsh/cordis.patch.yml"),
      [
        "- insert:",
        "    - id: rea-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        "        serverName: rea",
        "        transport: stdio",
        "        command: rea",
        "        args: [mcp]",
        "        env:",
        "          PATH: !!js caller.path",
        `          REA_KUNA_COMMAND: ${JSON.stringify(join(home, "kuna.exe"))}`,
        "",
      ].join("\n"),
    );
    const host = createSystemDoctorHost({ HOME: home, USERPROFILE: home });
    try {
      const inspections = await host.providerInspections?.(["dsh"]);
      expect(inspections?.find(({ id }) => id === "kuna")).toMatchObject({
        configured: true,
        available: false,
        checks: [
          expect.objectContaining({
            code: "unsupported_host",
            classification: "unsupported_host",
          }),
        ],
      });
    } finally {
      await host.close?.();
    }
  },
);

test.each([
  [{}, true],
  [{ HOME: "/selected/home" }, false],
  [{ REA_KUNA_CACHE_DIR: "/selected/cache" }, false],
])(
  "tracks USERPROFILE only when Kuna's home fallback needs it: %j",
  (environment, expected) => {
    expect(
      settingAffectsProbe("kuna", "USERPROFILE", environment, "linux"),
    ).toBe(expected);
  },
);
