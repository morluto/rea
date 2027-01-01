import { createDeferred } from "../../../fixtures/deferred.js";
import {
  chmod,
  lstat,
  mkdir,
  readlink,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, sep as separator } from "node:path";

import { expect, it as test, vi } from "vitest";

import { inspectKunaProviderOwned as inspectKunaProvider } from "./kunaResourceScope.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { processHasStopped } from "../../../support/process/observePosixProcess.js";
import { fakeKunaCalls, writeFakeKuna } from "./fakeKuna.js";
import { createSystemDoctorHost } from "../../../../src/doctorRuntime.js";
import { runDoctorOwned } from "../../../../src/application/Doctor.js";
import { explicitSetupRegistrationEnvironment } from "../../../../src/application/SetupRegistrationEnvironment.js";
import { absoluteCallerPath } from "../../../../src/filesystem/callerPath.js";
import { KunaProvider } from "../../../../src/kuna/KunaProvider.js";
import { runWithAnalysisOperationSnapshot } from "../../../../src/domain/analysisOperationSnapshot.js";
import * as StableFileHash from "../../../../src/filesystem/StableFileHash.js";
import {
  AnalysisCancelledError,
  OwnerCancellation,
} from "../../../../src/domain/analysisErrorCore.js";

vi.mock(
  import("../../../../src/contracts/catalog/defaultCatalogIdentity.js"),
  () =>
    import("../../../../src/contracts/catalog/defaultCatalogIdentity.fixture.js"),
);

const it = test.skipIf(process.platform === "win32");

const VERSION_PROBE_DEADLINE_MS = 10_000;

it("reports an unconfigured Kuna as a missing optional engine", async () => {
  expect(await inspectKunaProvider({})).toMatchObject({
    id: "kuna",
    configured: false,
    available: false,
    providerVersion: null,
    registrationEnvironment: {},
    checks: [
      {
        name: "installation",
        ok: false,
        code: "not_configured",
        classification: "missing_analysis_engine",
      },
    ],
  });
});

test.each([
  { name: "unset", environment: {}, configured: false },
  { name: "empty", environment: { REA_KUNA_COMMAND: "" }, configured: false },
  {
    name: "set",
    environment: { REA_KUNA_COMMAND: "/opt/kuna/bin/kuna" },
    configured: true,
  },
])(
  "reports the same configured state on an unsupported host when REA_KUNA_COMMAND is $name",
  async ({ environment, configured }) => {
    expect(await inspectKunaProvider(environment, "win32")).toMatchObject({
      configured,
      available: false,
      checks: [
        {
          code: "unsupported_host",
          classification: "unsupported_host",
          details: { configured },
        },
      ],
    });
  },
);

it("publishes the caller's explicit settings once the installation validates", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-");
  const kuna = await writeFakeKuna(root, {
    version: { stdout: "kuna 1.1000\n" },
  });
  const cache = join(root, "cache");
  const specs = join(root, "specs");
  await mkdir(specs);

  const inspection = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: cache,
    REA_KUNA_JOBS: "4",
    KUNA_SPECS: specs,
    UNRELATED: "not published",
  });

  expect(inspection).toMatchObject({
    configured: true,
    available: true,
    providerVersion: "1.1000",
    registrationEnvironment: {
      REA_KUNA_COMMAND: kuna,
      REA_KUNA_CACHE_DIR: cache,
      REA_KUNA_JOBS: "4",
      KUNA_SPECS: specs,
    },
    checks: [
      {
        name: "installation",
        ok: true,
        remediation: null,
        details: { command: kuna },
      },
      {
        name: "version",
        ok: true,
        detail: expect.stringMatching(
          /reports Kuna 1\.1000 \(sha256 [a-f0-9]{64}\)\.$/u,
        ),
        remediation: null,
        details: { version: "1.1000", verified_version: "1.1000" },
      },
      {
        name: "cache",
        ok: true,
        detail: `REA creates the Kuna project cache at ${cache} on first use.`,
      },
    ],
  });
  expect(Object.keys(inspection.registrationEnvironment)).toHaveLength(4);
});

it("publishes selected specification roots into the client registration", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-specs-");
  const kuna = await writeFakeKuna(root, {
    version: { stdout: "kuna 1.1000\n" },
  });
  const specs = join(root, "specs");
  const sleigh = join(root, "sleigh");
  await mkdir(specs);
  await mkdir(sleigh);
  const inspection = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    KUNA_SPECS: specs,
    SLEIGHHOME: sleigh,
  });
  expect(inspection.registrationEnvironment).toMatchObject({
    REA_KUNA_COMMAND: kuna,
    KUNA_SPECS: specs,
    SLEIGHHOME: sleigh,
  });
  expect(
    explicitSetupRegistrationEnvironment({
      KUNA_SPECS: specs,
      SLEIGHHOME: sleigh,
      UNRELATED: "not published",
    }),
  ).toEqual({
    KUNA_SPECS: specs,
    SLEIGHHOME: sleigh,
  });
  expect(
    explicitSetupRegistrationEnvironment({
      KUNA_SPECS: "relative/specs",
    }),
  ).toEqual({
    KUNA_SPECS: absoluteCallerPath("relative/specs"),
  });
});

it("flags an unverified release without failing the installation", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-version-");
  const kuna = await writeFakeKuna(root, {
    version: { stdout: "kuna 1.950\n" },
  });

  const inspection = await inspectKunaProvider({ REA_KUNA_COMMAND: kuna });

  expect(inspection.checks[1]).toMatchObject({
    name: "version",
    ok: true,
    detail: expect.stringContaining(
      "You may continue with the selected unverified release.",
    ),
    remediation: expect.stringContaining("setting REA_KUNA_COMMAND"),
    details: { verified_version: "1.1000" },
  });
});

it("reports a cache root REA cannot use without creating anything", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-cache-");
  const kuna = await writeFakeKuna(root);
  const occupied = join(root, "occupied");
  await writeFile(occupied, "not a directory");
  const existing = join(root, "existing");
  await mkdir(existing);

  const blocked = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: occupied,
  });
  const ready = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: existing,
  });

  expect(blocked.available).toBe(true);
  expect(blocked.checks[0]).toMatchObject({ name: "installation", ok: true });
  expect(blocked.checks.find(({ name }) => name === "cache")).toMatchObject({
    name: "cache",
    ok: false,
    code: "open_options_invalid",
  });
  expect(blocked.registrationEnvironment).toMatchObject({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: occupied,
  });
  expect(ready.checks.find(({ name }) => name === "cache")).toMatchObject({
    name: "cache",
    ok: true,
    detail: expect.stringContaining(`cached in ${existing}`),
  });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "reports a cache root REA cannot create under its nearest read-only parent",
  async () => {
    const root = await createTestTempDirectory("rea-kuna-doctor-create-");
    const kuna = await writeFakeKuna(root);
    const readOnly = join(root, "read-only");
    await mkdir(readOnly, { mode: 0o500 });

    const underReadOnly = await inspectKunaProvider({
      REA_KUNA_COMMAND: kuna,
      REA_KUNA_CACHE_DIR: join(readOnly, "nested", "cache"),
    });

    expect(
      underReadOnly.checks.find(({ name }) => name === "cache"),
    ).toMatchObject({
      name: "cache",
      ok: false,
      detail: expect.stringContaining(`${readOnly} is not writable`),
    });
  },
);

it("reports a cache root beneath a regular file as not a directory", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-create-");
  const kuna = await writeFakeKuna(root);
  const occupied = join(root, "occupied");
  await writeFile(occupied, "not a directory");

  const underFile = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: join(occupied, "cache"),
  });

  expect(underFile.checks.find(({ name }) => name === "cache")).toMatchObject({
    name: "cache",
    ok: false,
    detail: expect.stringContaining("not a directory"),
  });
});

it("reports a dangling cache link as unusable and accepts a resolving link", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-link-");
  const kuna = await writeFakeKuna(root);
  const dangling = join(root, "dangling");
  const missing = join(root, "missing-target");
  await symlink(missing, dangling);
  const target = join(root, "target");
  await mkdir(target);
  const resolving = join(root, "resolving");
  await symlink(target, resolving);

  const direct = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: dangling,
  });
  const trailing = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: `${dangling}${separator}`,
  });
  const beneath = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: join(dangling, "nested", "cache"),
  });
  const ready = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: resolving,
  });
  const readyTrailing = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: `${resolving}${separator}`,
  });

  for (const blocked of [direct, trailing, beneath]) {
    expect(blocked.available).toBe(true);
    expect(blocked.checks.find(({ name }) => name === "cache")).toMatchObject({
      name: "cache",
      ok: false,
      code: "open_options_invalid",
      detail: expect.stringContaining(
        `${dangling} is a symbolic link whose target does not exist.`,
      ),
    });
  }
  expect(trailing.checks.find(({ name }) => name === "cache")).toMatchObject({
    detail: expect.stringContaining(`${dangling}${separator}`),
    details: { cache_root: `${dangling}${separator}` },
  });
  for (const usable of [ready, readyTrailing]) {
    expect(usable.available).toBe(true);
    expect(usable.checks.find(({ name }) => name === "cache")).toMatchObject({
      name: "cache",
      ok: true,
      detail: expect.stringContaining("cached in"),
    });
  }
  expect(ready.checks.find(({ name }) => name === "cache")?.detail).toContain(
    resolving,
  );
  expect(await readlink(dangling)).toBe(missing);
  await expect(lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(join(dangling, "nested"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("keeps a trailing backslash as part of a POSIX cache path", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-backslash-");
  const kuna = await writeFakeKuna(root);
  const directory = join(root, "cache");
  await mkdir(directory);
  const named = `${directory}\\`;
  await writeFile(named, "not-a-directory");

  const inspection = await inspectKunaProvider({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: named,
  });

  expect(inspection.available).toBe(true);
  expect(inspection.checks.find(({ name }) => name === "cache")).toMatchObject({
    name: "cache",
    ok: false,
    code: "open_options_invalid",
    detail: expect.stringContaining(`${named} exists but is not a directory.`),
    details: expect.objectContaining({ cache_root: named }),
  });
  expect((await lstat(directory)).isDirectory()).toBe(true);
  expect((await lstat(named)).isFile()).toBe(true);
});

const doctorEnvironment = (root: string, kuna: string): NodeJS.ProcessEnv => ({
  HOME: root,
  PATH: "",
  JAVA_HOME: join(root, "missing-jdk"),
  GHIDRA_INSTALL_DIR: join(root, "missing-ghidra"),
  REA_KUNA_COMMAND: kuna,
  REA_KUNA_CACHE_DIR: join(root, "cache"),
});

it.each(["caller", "host"] as const)(
  "cancels and joins the composed Kuna doctor probe on %s cancellation",
  async (source) => {
    const root = await createTestTempDirectory("rea-kuna-doctor-cancel-");
    const gate = join(root, "release-version");
    const kuna = await writeFakeKuna(root, {
      version: { stdout: "kuna 1.833\n", gate },
    });
    const controller = new AbortController();
    const reason = { request: "cancel Kuna doctor" };
    const host = createSystemDoctorHost(
      doctorEnvironment(root, kuna),
      controller.signal,
    );
    let settled = false;
    const inspection = host.providerInspections!([]).then(
      () => {
        settled = true;
        return undefined;
      },
      (cause: unknown) => {
        settled = true;
        return cause;
      },
    );
    let closing: ReturnType<NonNullable<typeof host.close>> | undefined;
    try {
      await expect.poll(async () => (await fakeKunaCalls(kuna)).length).toBe(1);
      const probe = (await fakeKunaCalls(kuna))[0];
      if (probe === undefined) throw new Error("Missing Kuna version probe");
      expect(probe.argv).toEqual(["--version"]);
      if (source === "caller") controller.abort(reason);
      else closing = host.close!();
      await expect.poll(() => settled).toBe(true);
      expect(Date.now() - probe.at).toBeLessThan(VERSION_PROBE_DEADLINE_MS);
      const failure = await inspection;
      expect(failure).toBeInstanceOf(AnalysisCancelledError);
      if (!(failure instanceof AnalysisCancelledError))
        throw new Error("Expected Kuna inspection cancellation");
      expect(failure.operation).toBe("doctor");
      expect(failure.cause).toBe(
        source === "caller" ? reason : OwnerCancellation.startupOwnerClosed,
      );
      expect(await processHasStopped(probe.pid)).toBe(true);
      await closing;
      expect(await fakeKunaCalls(kuna)).toHaveLength(1);
    } finally {
      await writeFile(gate, "release");
      await inspection;
      await closing;
      await host.close!();
    }
  },
);

it("does not launch the composed Kuna probe for an already cancelled caller", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-preabort-");
  const kuna = await writeFakeKuna(root);
  const controller = new AbortController();
  controller.abort({ request: "cancel before inspection" });
  const host = createSystemDoctorHost(
    doctorEnvironment(root, kuna),
    controller.signal,
  );
  try {
    await expect(host.providerInspections!([])).rejects.toBeDefined();
    expect(await fakeKunaCalls(kuna)).toEqual([]);
  } finally {
    await host.close!();
  }
});

it("keeps a healthy composed Kuna inspection when the caller stays active", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-active-");
  const kuna = await writeFakeKuna(root);
  const host = createSystemDoctorHost(
    doctorEnvironment(root, kuna),
    new AbortController().signal,
  );
  try {
    expect(await host.providerInspections!([])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "kuna",
          available: true,
          providerVersion: "1.833",
        }),
      ]),
    );
    expect(await fakeKunaCalls(kuna)).toHaveLength(1);
  } finally {
    await host.close!();
  }
});

it("projects the fake Kuna through the completed doctor workflow", async () => {
  const root = await createTestTempDirectory("rea-kuna-public-doctor-");
  const kuna = await writeFakeKuna(root);
  const host = createSystemDoctorHost(
    doctorEnvironment(root, kuna),
    new AbortController().signal,
  );
  try {
    const report = await runDoctorOwned(undefined, host, {
      providers: ["kuna"],
      skill: false,
      clients: [],
    });
    expect(report).toMatchObject({
      native_analysis: {
        status: "available",
        available_providers: expect.arrayContaining(["kuna"]),
        blocking_checks: [],
        target_support: "not_checked",
      },
    });
    expect(report.providerInspections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "kuna",
          available: true,
          providerVersion: "1.833",
          checks: expect.arrayContaining([
            expect.objectContaining({ name: "installation", ok: true }),
          ]),
        }),
      ]),
    );
    expect(await fakeKunaCalls(kuna)).toHaveLength(1);
  } finally {
    await host.close!();
  }
});

it.each([
  ["REA_KUNA_CACHE_DIR", "relative"],
  ["REA_KUNA_CACHE_MAX_BYTES", "0"],
  ["REA_KUNA_PROJECT_TIMEOUT_MS", "0"],
  ["REA_KUNA_TIMEOUT_MS", "0"],
  ["REA_KUNA_JOBS", "33"],
] as const)(
  "recommends repairing %s without replacing a valid executable",
  async (setting, value) => {
    const root = await createTestTempDirectory("rea-kuna-setting-remediation-");
    const command = join(root, "caller-kuna");
    const inspection = await inspectKunaProvider({
      REA_KUNA_COMMAND: command,
      [setting]: value,
    });
    expect(inspection.available).toBe(false);
    expect(inspection.checks[0]).toMatchObject({
      code: "open_options_invalid",
      classification: "config_drift",
      details: { setting },
      remediation: expect.stringContaining(`Correct ${setting}`),
    });
    expect(inspection.checks[0]?.remediation).not.toContain("REA_KUNA_COMMAND");
    await expect(lstat(command)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it.each([
  { name: "a failing version probe", setup: "probe" },
  { name: "a non-executable command", setup: "mode" },
  { name: "a missing command", setup: "missing" },
] as const)("agrees with runtime availability for $name", async ({ setup }) => {
  const root = await createTestTempDirectory("rea-kuna-doctor-admission-");
  const kuna =
    setup === "missing"
      ? join(root, "missing-kuna")
      : await writeFakeKuna(
          root,
          setup === "probe" ? { version: { exit: 3 } } : {},
        );
  if (setup === "mode") await chmod(kuna, 0o644);
  const environment = { REA_KUNA_COMMAND: kuna };

  const doctor = await inspectKunaProvider(environment);
  const runtime = new KunaProvider(environment).inspectAvailability();

  expect(doctor.available).toBe(runtime.status === "available");
  expect(doctor.available).toBe(setup === "probe");
  if (runtime.status === "unavailable")
    expect(doctor.checks[0]).toMatchObject({
      name: "installation",
      ok: false,
      code: runtime.code,
      detail: runtime.reason,
      remediation: runtime.remediation,
    });
  if (setup === "probe")
    expect(doctor.checks[1]).toMatchObject({
      name: "version",
      ok: false,
      code: "version_unresolved",
      details: {
        probe_failure_reason: "process",
        exit_code: 3,
        signal: null,
        deadline_ms: VERSION_PROBE_DEADLINE_MS,
      },
    });
});

it("reports a spec read that exceeds the function timeout as a failed check", async () => {
  const root = await createTestTempDirectory("rea-kuna-doctor-spec-timeout-");
  const kuna = await writeFakeKuna(root, {
    version: { stdout: "kuna 1.1000\n" },
  });
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const hashReleased = createDeferred<void>();
  const original = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla"))
        await new Promise<void>((resolve) => {
          void hashReleased.promise.then(resolve);
          if (options.signal?.aborted === true) resolve();
          options.signal?.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
      return original(path, options);
    });
  try {
    const inspection = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "kuna.function_timeout_ms": 50 } },
      () =>
        inspectKunaProvider({
          REA_KUNA_COMMAND: kuna,
          REA_KUNA_CACHE_DIR: join(root, "cache"),
          KUNA_SPECS: specs,
        }),
    );
    expect(inspection.available).toBe(true);
    expect(inspection.checks).toContainEqual(
      expect.objectContaining({
        name: "version",
        ok: false,
        code: "provider_timeout",
        classification: "runtime_failure",
        remediation: expect.stringContaining("kuna.function_timeout_ms"),
        details: { timeout_ms: 50 },
      }),
    );
  } finally {
    hashReleased.resolve();
    hash.mockRestore();
  }
});
