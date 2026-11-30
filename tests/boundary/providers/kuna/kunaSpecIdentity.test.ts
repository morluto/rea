import { createHash } from "node:crypto";
import { Dir } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it as test, vi } from "vitest";

import { commitExecutionProfile } from "../../../../src/application/binary/BinarySessionExecution.js";
import { DEFAULT_KUNA_FUNCTION_TIMEOUT_MS } from "../../../../src/domain/analysisResourceLimits.js";
import { runWithAnalysisOperationSnapshot } from "../../../../src/domain/analysisOperationSnapshot.js";
import { Deadline } from "../../../../src/domain/deadline.js";
import { absoluteCallerPath } from "../../../../src/filesystem/callerPath.js";
import { OwnedDirectoryHandle } from "../../../../src/filesystem/OwnedDirectoryHandle.js";
import { OwnedFileHandle } from "../../../../src/filesystem/OwnedFileHandle.js";
import { RegularFileCleanupFailure } from "../../../../src/filesystem/OwnedRegularFile.js";
import * as StableFileHash from "../../../../src/filesystem/StableFileHash.js";
import * as OwnedCommand from "../../../../src/process/OwnedCommand.js";
import {
  kunaFileCleanupError,
  kunaInstallationDialect,
} from "../../../../src/kuna/KunaCommand.js";
import { createKunaResourceScope } from "../../../../src/kuna/KunaInstallation.js";
import type { KunaInstallation } from "../../../../src/kuna/KunaInstallation.js";
import { kunaProjectKey } from "../../../../src/kuna/KunaCacheManifest.js";
import { kunaSessionDialect } from "../../../../src/kuna/KunaSessionEvidence.js";
import { KunaProjectCache } from "../../../../src/kuna/KunaProjectCache.js";
import {
  identifyKunaExternalSpecs,
  type KunaSpecIdentityOptions,
} from "../../../../src/kuna/KunaSpecIdentity.js";
import { AnalysisCleanupLease } from "../../../../src/resources/AnalysisCleanupLease.js";
import { classifyProviderFailure } from "../../../../src/providers/classifyProviderFailure.js";
import type { RetainedResourceScope } from "../../../../src/ports/AnalysisProvider.js";
import { awaitAcknowledgement } from "../../../fixtures/lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { fakeKunaCalls, writeFakeKuna } from "./fakeKuna.js";
import { inspectKunaInstallationOwned } from "./kunaResourceScope.js";
import { withKunaProjectDeadline } from "./kunaProjectRequest.js";
import { session } from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const idleLease = () => new AnalysisCleanupLease(async () => undefined, []);

/** Direct reads use the configured function timeout. Production passes its own clock. */
const specRead = (
  options: Omit<KunaSpecIdentityOptions, "operation" | "deadline" | "budget">,
): KunaSpecIdentityOptions => {
  const deadline = {
    setting: "REA_KUNA_TIMEOUT_MS" as const,
    ms: DEFAULT_KUNA_FUNCTION_TIMEOUT_MS,
    source: "default" as const,
  };
  return {
    operation: "kuna:spec-identity",
    deadline,
    budget: Deadline.after(deadline.ms),
    ...options,
  };
};

const recordedSha256 = (value: unknown): string => {
  if (!Array.isArray(value))
    throw new Error("spec diagnostics were not a list");
  const record: unknown = value[0];
  if (typeof record !== "object" || record === null)
    throw new Error("spec diagnostics omitted the record");
  if (!("sha256" in record) || typeof record.sha256 !== "string")
    throw new Error("spec diagnostics omitted sha256");
  return record.sha256;
};

const keyFor = (
  installation: KunaInstallation,
  targetSha256: string,
  targetBasename: string,
) =>
  kunaProjectKey({
    targetSha256,
    targetBasename,
    kunaSha256: installation.sha256,
    kunaCommand: installation.configuration.command,
    kunaExecutable: installation.executable,
    kunaVersion: installation.version,
    jobs: installation.configuration.jobs,
    externalSpecs: installation.externalSpecIdentities,
  });

const installed = async (
  root: string,
  environment: Readonly<Record<string, string>>,
) => {
  const kuna = await writeFakeKuna(root);
  const result = await inspectKunaInstallationOwned({
    REA_KUNA_COMMAND: kuna,
    REA_KUNA_CACHE_DIR: join(root, "cache"),
    ...environment,
  });
  if (!result.ok) throw new Error(result.error.reason);
  return { kuna, installation: result.value };
};

it("keeps an unchanged specification tree in the profile and export key", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-stable-");
  const specs = join(root, "specs");
  await mkdir(join(specs, "x86"), { recursive: true });
  await writeFile(join(specs, "x86", "base.sla"), "same");
  const first = await installed(root, { KUNA_SPECS: specs });
  const second = await installed(root, { KUNA_SPECS: specs });
  expect(first.installation.externalSpecIdentities).toEqual(
    second.installation.externalSpecIdentities,
  );
  expect(first.installation.externalSpecIdentities).toEqual([
    {
      variable: "KUNA_SPECS",
      path: specs,
      status: "identified",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
    },
  ]);
  const target = "ab".repeat(32);
  expect(keyFor(first.installation, target, "program")).toBe(
    keyFor(second.installation, target, "program"),
  );
  const { profile } = await session(
    "rea-kuna-spec-profile-",
    {},
    { KUNA_SPECS: specs },
  );
  expect(profile.parameters.external_specs).toEqual(
    first.installation.externalSpecIdentities,
  );
});

it("changes the profile, export key and cache entry when spec bytes change", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-rebuild-");
  const specs = join(root, "specs");
  const specFile = join(specs, "x.sla");
  await mkdir(specs);
  await writeFile(specFile, "version-a");
  const { kuna, installation } = await installed(root, { KUNA_SPECS: specs });
  const cache = new KunaProjectCache(installation.configuration.cacheRoot, {
    maxBytes: 64 * 1024 ** 2,
  });
  const targetPath = join(root, "program");
  await writeFile(targetPath, "program");
  const digest = createHash("sha256").update("program").digest("hex");
  const firstExport = await cache.build(
    withKunaProjectDeadline({
      installation,
      targetPath,
      targetSha256: digest,
    }),
  );
  const { profile, open } = await session(
    "rea-kuna-spec-health-",
    {},
    { KUNA_SPECS: specs },
  );
  expect(profile.parameters.external_specs).toEqual(
    installation.externalSpecIdentities,
  );
  await writeFile(specFile, "version-b");
  const rebuilt = await installed(root, { KUNA_SPECS: specs });
  expect(rebuilt.installation.externalSpecIdentities).toMatchObject([
    { variable: "KUNA_SPECS", path: specs, status: "identified" },
  ]);
  const before = installation.externalSpecIdentities[0];
  const after = rebuilt.installation.externalSpecIdentities[0];
  if (before?.status !== "identified" || after?.status !== "identified")
    throw new Error("specification tree was not identified");
  expect(after.sha256).not.toBe(before.sha256);
  const targetSha256 = "cd".repeat(32);
  expect(keyFor(installation, targetSha256, "program")).not.toBe(
    keyFor(rebuilt.installation, targetSha256, "program"),
  );

  const client = open();
  const health = await client.execute("health", {});
  expect(health.ok).toBe(false);
  if (health.ok) throw new Error("changed specifications were accepted");
  expect(health.error).toMatchObject({
    diagnostics: {
      committed_external_specs: installation.externalSpecIdentities,
      observed_external_specs: [
        {
          variable: "KUNA_SPECS",
          path: specs,
          status: "identified",
          sha256: after.sha256,
        },
      ],
    },
  });

  try {
    const secondExport = await cache.build(
      withKunaProjectDeadline({
        installation: rebuilt.installation,
        targetPath,
        targetSha256: digest,
      }),
    );
    expect(firstExport.ok && secondExport.ok).toBe(true);
    if (!firstExport.ok || !secondExport.ok)
      throw new Error("export did not publish");
    expect(secondExport.value.key).not.toBe(firstExport.value.key);
    expect(secondExport.value.manifest.inputs.external_specs).toEqual(
      rebuilt.installation.externalSpecIdentities,
    );
    expect(
      (await fakeKunaCalls(kuna)).filter(
        ({ argv }) => argv[0] === "decompile-project",
      ),
    ).toHaveLength(2);
  } finally {
    expect((await cache.close()).ok).toBe(true);
  }
});

it("refuses a launch when the tree differs from the committed profile", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-diverge-");
  const specs = join(root, "specs");
  const specFile = join(specs, "x.sla");
  await mkdir(specs);
  await writeFile(specFile, "version-a");
  const { open, kuna } = await session(
    "rea-kuna-spec-diverge-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect(
    (await client.execute("procedure_assembly", { procedure: "main" })).ok,
  ).toBe(true);
  await writeFile(specFile, "version-b");
  const refused = await client.execute("list_strings", {});
  expect(refused.ok).toBe(false);
  if (refused.ok) throw new Error("diverged specifications were accepted");
  expect(refused.error).toMatchObject({
    _tag: "ProviderAdapterError",
    diagnostics: {
      reason: "spec_identity_diverged",
      committed_external_specs: [
        { variable: "KUNA_SPECS", path: specs, status: "identified" },
      ],
      observed_external_specs: [
        { variable: "KUNA_SPECS", path: specs, status: "identified" },
      ],
    },
  });
  const diagnostics = refused.error.diagnostics;
  if (diagnostics === undefined)
    throw new Error("divergence omitted diagnostics");
  expect(recordedSha256(diagnostics["observed_external_specs"])).not.toBe(
    recordedSha256(diagnostics["committed_external_specs"]),
  );
  expect(
    (await client.execute("procedure_assembly", { procedure: "main" })).ok,
  ).toBe(true);
  const addressed = await client.execute("procedure_address", {
    procedure: "0x9999",
  });
  expect(addressed.ok).toBe(false);
  if (addressed.ok) throw new Error("graph launch skipped the spec check");
  expect(addressed.error).toMatchObject({
    _tag: "ProviderAdapterError",
    diagnostics: { reason: "spec_identity_diverged" },
  });
  expect(
    (await fakeKunaCalls(kuna)).filter(
      ({ argv }) => argv[0] === "decompile-graph",
    ),
  ).toHaveLength(0);
});

it("serves an adopted project without hashing the specification tree", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-cached-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open } = await session(
    "rea-kuna-spec-cached-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect(
    (await client.execute("procedure_assembly", { procedure: "main" })).ok,
  ).toBe(true);
  await rm(specs, { recursive: true });
  expect(
    (await client.execute("procedure_assembly", { procedure: "main" })).ok,
  ).toBe(true);
});

it("uses one unknown fence for the profile and the export key", async () => {
  const resolved = absoluteCallerPath("relative/specs");
  const { open, cacheRoot, profile } = await session(
    "rea-kuna-spec-unknown-key-",
    {},
    { KUNA_SPECS: "relative/specs" },
  );
  const client = open();
  const result = await client.execute("procedure_assembly", {
    procedure: "main",
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error("unknown specification export failed");
  const names = await readdir(join(cacheRoot, "projects"));
  expect(names).toHaveLength(1);
  const manifest = JSON.parse(
    await readFile(
      join(cacheRoot, "projects", names[0]!, "manifest.json"),
      "utf8",
    ),
  ) as {
    key: string;
    inputs: { external_specs: unknown };
  };
  expect(manifest.key).toBe(names[0]);
  expect(manifest.inputs.external_specs).toMatchObject([
    {
      variable: "KUNA_SPECS",
      path: resolved,
      status: "unknown",
      reason: "unreadable",
      reuse_fence: expect.stringMatching(UUID),
    },
  ]);
  expect(result.value.analysisProfile?.parameters["external_specs"]).toEqual(
    manifest.inputs.external_specs,
  );
  const profiled = commitExecutionProfile(
    "procedure_assembly",
    result,
    profile,
  );
  expect(profiled.ok).toBe(true);
  if (!profiled.ok) throw new Error("committed profile was refused");
  expect(profiled.value.analysisProfile?.parameters["external_specs"]).toEqual(
    manifest.inputs.external_specs,
  );
  expect((await client.close()).ok).toBe(true);
});

it("returns a typed cancellation when the spec scan is aborted", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-cancel-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open } = await session(
    "rea-kuna-spec-cancel-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  const controller = new AbortController();
  const original = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla")) controller.abort();
      return original(path, options);
    });
  try {
    const result = await client.execute(
      "procedure_assembly",
      { procedure: "main" },
      { signal: controller.signal },
    );
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("cancelled spec scan succeeded");
    expect(result.error._tag).toBe("AnalysisCancelledError");
  } finally {
    hash.mockRestore();
  }
});

it("does not cancel the export when the standalone decompile scan is aborted", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-independent-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open, kuna } = await session(
    "rea-kuna-spec-independent-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  let releaseScan: () => void = () => undefined;
  const scanHeld = new Promise<void>((resolve) => {
    releaseScan = resolve;
  });
  let markStarted: () => void = () => undefined;
  const scanStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const original = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (!String(path).endsWith(".sla")) return original(path, options);
      markStarted();
      await scanHeld;
      return original(path, options);
    });
  const caller = new AbortController();
  const run = client.execute(
    "procedure_pseudo_code",
    { procedure: "main" },
    { signal: caller.signal },
  );
  try {
    await awaitAcknowledgement(scanStarted, run, "decompile spec scan");
    caller.abort();
    releaseScan();
    const result = await run;
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("aborted decompile succeeded");
    expect(result.error._tag).toBe("AnalysisCancelledError");
    let watchingExport = true;
    const exportStarted = (async () => {
      while (watchingExport) {
        const calls = await fakeKunaCalls(kuna);
        if (calls.some(({ argv }) => argv[0] === "decompile-project")) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    try {
      await awaitAcknowledgement(
        exportStarted,
        new Promise(() => undefined),
        "export after the decompile abort",
      );
    } finally {
      watchingExport = false;
      await Promise.allSettled([exportStarted]);
    }
  } finally {
    caller.abort();
    releaseScan();
    await Promise.allSettled([run]);
    hash.mockRestore();
  }
});

it("reports a spec close that fails after its wait is cancelled", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-cancel-close-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open } = await session(
    "rea-kuna-spec-cancel-close-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  let releaseClose: () => void = () => undefined;
  const closeUnblocked = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  let markReached: () => void = () => undefined;
  const closeReached = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  let watching = false;
  const originalHash = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla")) watching = true;
      return originalHash(path, options);
    });
  const originalClose = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (!watching) return originalClose.call(this);
      watching = false;
      markReached();
      await closeUnblocked;
      await originalClose.call(this);
      throw new Error("spec file close failed");
    });
  const caller = new AbortController();
  const run = client.execute(
    "procedure_pseudo_code",
    { procedure: "main", analysis: "independent_fresh" },
    { signal: caller.signal },
  );
  let closing: ReturnType<typeof client.close> | undefined;
  try {
    await awaitAcknowledgement(closeReached, run, "spec close");
    caller.abort();
    closing = client.close();
    let closeSettled = false;
    void closing.then(
      () => {
        closeSettled = true;
      },
      () => {
        closeSettled = true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    releaseClose();
    expect((await closing).ok).toBe(true);
    await run;
  } finally {
    caller.abort();
    releaseClose();
    await Promise.allSettled([
      run,
      ...(closing === undefined ? [] : [closing]),
    ]);
    hash.mockRestore();
    close.mockRestore();
  }
});

it("charges spec scan time against the child deadline", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-budget-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open, kuna } = await session(
    "rea-kuna-spec-budget-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  // The child's granted timeout is observed directly, so load can only make
  // it smaller; the wide budget keeps a slow scan from refusing the spawn.
  const budgetMs = 2_000;
  const scanMs = 300;
  const original = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla"))
        await new Promise((resolve) => setTimeout(resolve, scanMs));
      return original(path, options);
    });
  const granted: number[] = [];
  const originalRun = OwnedCommand.runOwnedCommand;
  const run = vi
    .spyOn(OwnedCommand, "runOwnedCommand")
    .mockImplementation(async (command, limits, options) => {
      if (command.arguments[0] === "strings" && limits.timeoutMs !== null)
        granted.push(limits.timeoutMs);
      return originalRun(command, limits, options);
    });
  try {
    const listed = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "kuna.project_timeout_ms": budgetMs } },
      () => client.execute("list_strings", {}),
    );
    expect(listed.ok).toBe(true);
    expect(granted).toHaveLength(1);
    // Timers never fire early by more than a millisecond.
    expect(granted[0]).toBeLessThanOrEqual(budgetMs - scanMs + 1);
    expect(granted[0]).toBeGreaterThan(0);
    expect(
      (await fakeKunaCalls(kuna)).filter(({ argv }) => argv[0] === "strings"),
    ).toHaveLength(1);
  } finally {
    hash.mockRestore();
    run.mockRestore();
  }
});

it("returns a typed timeout when the spec scan exceeds the operation deadline", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-timeout-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open, kuna } = await session(
    "rea-kuna-spec-timeout-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect(
    (await client.execute("procedure_assembly", { procedure: "main" })).ok,
  ).toBe(true);
  const callsBefore = (await fakeKunaCalls(kuna)).length;
  const original = StableFileHash.hashStableFile;
  let releaseHash: () => void = () => undefined;
  const hashRelease = new Promise<void>((resolve) => {
    releaseHash = resolve;
  });
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla")) {
        await new Promise<void>((resolve) => {
          const finish = () => resolve();
          if (options.signal?.aborted === true) {
            finish();
            return;
          }
          options.signal?.addEventListener("abort", finish, { once: true });
          void hashRelease.then(finish);
        });
      }
      return original(path, options);
    });
  try {
    const refused = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "kuna.project_timeout_ms": 1 } },
      () => client.execute("list_strings", {}),
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("spec scan ignored the deadline");
    expect(refused.error).toMatchObject({
      _tag: "AnalysisTimeoutError",
      timeoutMs: 1,
      limit: {
        setting: "kuna.project_timeout_ms",
        effective_value: 1,
        unit: "ms",
      },
    });
    expect((await fakeKunaCalls(kuna)).length).toBe(callsBefore);
  } finally {
    releaseHash();
    hash.mockRestore();
  }
});

it("bounds an installation spec read with the function timeout", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-install-timeout-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const kuna = await writeFakeKuna(root);
  const original = StableFileHash.hashStableFile;
  let markStarted: () => void = () => undefined;
  const scanStarted = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let releaseHash: () => void = () => undefined;
  const hashRelease = new Promise<void>((resolve) => {
    releaseHash = resolve;
  });
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (!String(path).endsWith(".sla")) return original(path, options);
      markStarted();
      await new Promise<void>((resolve) => {
        const finish = () => resolve();
        if (options.signal?.aborted === true) {
          finish();
          return;
        }
        options.signal?.addEventListener("abort", finish, { once: true });
        void hashRelease.then(finish);
      });
      return original(path, options);
    });
  const run = runWithAnalysisOperationSnapshot(
    { revision: 1, overrides: { "kuna.function_timeout_ms": 200 } },
    () =>
      inspectKunaInstallationOwned({
        REA_KUNA_COMMAND: kuna,
        REA_KUNA_CACHE_DIR: join(root, "cache"),
        KUNA_SPECS: specs,
      }),
  );
  try {
    await awaitAcknowledgement(scanStarted, run, "installation spec scan");
    await expect(run).rejects.toMatchObject({
      _tag: "AnalysisTimeoutError",
      timeoutMs: 200,
      limit: {
        setting: "kuna.function_timeout_ms",
        effective_value: 200,
        unit: "ms",
      },
    });
  } finally {
    releaseHash();
    await Promise.allSettled([run]);
    hash.mockRestore();
  }
});

it("scans again after a clean installation spec timeout", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-timeout-retry-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open } = await session(
    "rea-kuna-spec-timeout-retry-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  const original = StableFileHash.hashStableFile;
  let releaseHash: () => void = () => undefined;
  const hashRelease = new Promise<void>((resolve) => {
    releaseHash = resolve;
  });
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (!String(path).endsWith(".sla")) return original(path, options);
      await new Promise<void>((resolve) => {
        const finish = () => resolve();
        if (options.signal?.aborted === true) {
          finish();
          return;
        }
        options.signal?.addEventListener("abort", finish, { once: true });
        void hashRelease.then(finish);
      });
      return original(path, options);
    });
  try {
    const refused = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "kuna.function_timeout_ms": 200 } },
      () => client.execute("health", {}),
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("installation spec timeout was cached");
    expect(refused.error).toMatchObject({
      _tag: "AnalysisTimeoutError",
      timeoutMs: 200,
      limit: { setting: "kuna.function_timeout_ms", effective_value: 200 },
    });
  } finally {
    releaseHash();
    hash.mockRestore();
  }
  expect((await client.execute("health", {})).ok).toBe(true);
});

it("keeps a spec-file close failure on the timeout that stopped the read", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-timeout-close-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open, kuna } = await session(
    "rea-kuna-spec-timeout-close-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  const callsBefore = (await fakeKunaCalls(kuna)).length;
  // The close blocks until the scan's own deadline fires, so the timeout
  // always lands while the spec descriptor is open. The test-owned release
  // ends that wait in teardown even if the deadline never fires.
  let scanSignal: AbortSignal | undefined;
  let releaseClose: () => void = () => undefined;
  const closeReleased = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const originalHash = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla")) scanSignal = options.signal;
      return originalHash(path, options);
    });
  const originalClose = OwnedFileHandle.prototype.close;
  let failClose = true;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      const signal = scanSignal;
      if (signal === undefined || !failClose) return originalClose.call(this);
      failClose = false;
      await new Promise<void>((resolve) => {
        void closeReleased.then(resolve);
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      throw new Error("spec file close failed");
    });
  let failure: { readonly cleanupIncomplete: boolean } | undefined;
  try {
    const refused = await runWithAnalysisOperationSnapshot(
      { revision: 1, overrides: { "kuna.project_timeout_ms": 500 } },
      () => client.execute("list_strings", {}),
    );
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("timed-out spec read was accepted");
    failure = refused.error;
    expect(refused.error.cleanupIncomplete).toBe(true);
    expect(refused.error.cleanupPrimary ?? refused.error).toMatchObject({
      _tag: "AnalysisTimeoutError",
      limit: { setting: "kuna.project_timeout_ms", effective_value: 500 },
    });
    expect((await fakeKunaCalls(kuna)).length).toBe(callsBefore);
  } finally {
    releaseClose();
    hash.mockRestore();
    close.mockRestore();
  }
  // Closing the client retries the retained descriptor and clears the report.
  expect((await client.close()).ok).toBe(true);
  expect(failure?.cleanupIncomplete).toBe(false);
});

it("keeps a shared export's spec-close lease after the starting client closes", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-shared-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { open, provider } = await session(
    "rea-kuna-spec-shared-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const first = open();
  const second = open();
  expect((await first.execute("health", {})).ok).toBe(true);
  expect((await second.execute("health", {})).ok).toBe(true);
  let hashingSpec = false;
  let releaseClose: () => void = () => undefined;
  const closeUnblocked = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  let markReached: () => void = () => undefined;
  const scanWaiting = new Promise<void>((resolve) => {
    markReached = resolve;
  });
  const originalHash = StableFileHash.hashStableFile;
  const hash = vi
    .spyOn(StableFileHash, "hashStableFile")
    .mockImplementation(async (path, options) => {
      if (String(path).endsWith(".sla")) hashingSpec = true;
      return originalHash(path, options);
    });
  const originalClose = OwnedFileHandle.prototype.close;
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementation(async function (this: OwnedFileHandle) {
      if (!hashingSpec) return originalClose.call(this);
      hashingSpec = false;
      markReached();
      await closeUnblocked;
      await originalClose.call(this);
      throw new Error("spec file close failed");
    });
  const firstRun = first.execute("procedure_assembly", { procedure: "main" });
  const secondRun = second.execute("procedure_assembly", { procedure: "main" });
  try {
    await awaitAcknowledgement(
      scanWaiting,
      Promise.all([firstRun, secondRun]),
      "shared export spec close",
    );
    expect(await first.close()).toEqual({ ok: true, value: null });
    releaseClose();
    const failed = await secondRun;
    expect(failed.ok).toBe(false);
    if (failed.ok) throw new Error("shared export hid the spec close");
    expect(failed.error.cleanupIncomplete).toBe(true);
    await firstRun;
    expect(failed.error.cleanupIncomplete).toBe(true);
    expect((await second.close()).ok).toBe(true);
    expect(failed.error.cleanupIncomplete).toBe(false);
    expect((await provider.closeOwnedResources()).ok).toBe(true);
  } finally {
    releaseClose();
    await Promise.allSettled([firstRun, secondRun]);
    hash.mockRestore();
    close.mockRestore();
  }
});

it("stops a spec directory at the entry allowance", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-limit-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "a.sla"), "a");
  await writeFile(join(specs, "b.sla"), "b");
  const identified = await identifyKunaExternalSpecs(
    [{ variable: "KUNA_SPECS", path: specs }],
    specRead({
      platform: "linux",
      maxEntries: 1,
      retainFailedClose: () => idleLease(),
    }),
  );
  expect(identified).toMatchObject([
    {
      variable: "KUNA_SPECS",
      path: specs,
      status: "unknown",
      reason: "limit",
      reuse_fence: expect.stringMatching(UUID),
    },
  ]);
  expect(identified[0]).not.toHaveProperty("sha256");
});

it("retains a specification directory whose close failed", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-close-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const retained: AnalysisCleanupLease[] = [];
  const close = vi
    .spyOn(OwnedDirectoryHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedDirectoryHandle) {
      close.mockRestore();
      await this.close();
      throw new Error("spec directory close failed");
    });
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs(
      [{ variable: "KUNA_SPECS", path: specs }],
      specRead({
        platform: "linux",
        retainFailedClose: (owner, resource) => {
          const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
          retained.push(lease);
          return lease;
        },
      }),
    );
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    reason: "unavailable",
    cleanup: { resources: [specs] },
    cleanupLeases: [retained[0]],
  });
  const classified = classifyProviderFailure(
    thrown,
    kunaSessionDialect("procedure_assembly"),
  );
  expect(classified.cleanupIncomplete).toBe(true);
  await retained[0]?.release();
  expect(classified.cleanupIncomplete).toBe(false);
});

it("keeps a launch's spec-directory close failure on the command scope", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-launch-dir-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const { open, kuna } = await session(
    "rea-kuna-spec-launch-dir-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  const callsBefore = (await fakeKunaCalls(kuna)).length;
  const close = vi
    .spyOn(OwnedDirectoryHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedDirectoryHandle) {
      close.mockRestore();
      await this.close();
      throw new Error("spec directory close failed");
    });
  let failure: { readonly cleanupIncomplete: boolean } | undefined;
  try {
    const refused = await client.execute("list_strings", {});
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("launch hid the directory close");
    failure = refused.error;
    expect(refused.error.cleanupIncomplete).toBe(true);
    expect(refused.error.cleanupResources).toContain(specs);
    expect((await fakeKunaCalls(kuna)).length).toBe(callsBefore);
  } finally {
    close.mockRestore();
  }
  // The command scope retries the retained handle when the client closes.
  expect((await client.close()).ok).toBe(true);
  expect(failure?.cleanupIncomplete).toBe(false);
});

/** Fail the next directory close after really closing it, so a retry succeeds. */
const failNextDirectoryClose = (duringClose?: () => void) => {
  const close = vi
    .spyOn(OwnedDirectoryHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedDirectoryHandle) {
      close.mockRestore();
      duringClose?.();
      await this.close();
      throw new Error("spec directory close failed");
    });
  return close;
};

it("keeps a cancelled directory listing's cancellation beside its failed close", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-dir-cancel-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const caller = new AbortController();
  const originalRead = Dir.prototype.read as (this: Dir) => Promise<unknown>;
  // The caller cancels while the listing is open; the loop observes it next.
  const read = vi.spyOn(Dir.prototype, "read").mockImplementationOnce(function (
    this: Dir,
  ) {
    caller.abort();
    return originalRead.call(this);
  } as unknown as typeof Dir.prototype.read);
  const close = failNextDirectoryClose();
  const retained: AnalysisCleanupLease[] = [];
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs(
      [{ variable: "KUNA_SPECS", path: specs }],
      specRead({
        platform: "linux",
        signal: caller.signal,
        retainFailedClose: (owner, resource) => {
          const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
          retained.push(lease);
          return lease;
        },
      }),
    );
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    read.mockRestore();
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    _tag: "AnalysisCancelledError",
    cleanupIncomplete: true,
    cleanupResources: [specs],
  });
  await retained[0]?.release();
  expect(thrown).toMatchObject({ cleanupIncomplete: false });
});

it("reports a deadline-stopped directory listing as a timeout beside its failed close", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-dir-timeout-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const originalRead = Dir.prototype.read as (this: Dir) => Promise<unknown>;
  // The 50 ms scan deadline fires while this read is still pending, so the
  // listing loop observes it on its next check.
  const read = vi
    .spyOn(Dir.prototype, "read")
    .mockImplementationOnce(async function (this: Dir) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return originalRead.call(this);
    } as unknown as typeof Dir.prototype.read);
  const close = failNextDirectoryClose();
  const retained: AnalysisCleanupLease[] = [];
  const deadline = {
    setting: "REA_KUNA_TIMEOUT_MS" as const,
    ms: 50,
    source: "runtime" as const,
  };
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs([{ variable: "KUNA_SPECS", path: specs }], {
      operation: "kuna:spec-identity",
      deadline,
      budget: Deadline.after(deadline.ms),
      platform: "linux",
      retainFailedClose: (owner, resource) => {
        const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
        retained.push(lease);
        return lease;
      },
    });
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    read.mockRestore();
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    _tag: "AnalysisTimeoutError",
    cleanupIncomplete: true,
    cleanupResources: [specs],
    limit: { setting: "kuna.function_timeout_ms", effective_value: 50 },
  });
  await retained[0]?.release();
  expect(thrown).toMatchObject({ cleanupIncomplete: false });
});

it("keeps a cancellation that arrives while a finished listing closes", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-dir-close-cancel-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const caller = new AbortController();
  // Enumeration finished; the caller cancels while the close is pending.
  const close = failNextDirectoryClose(() => caller.abort());
  const retained: AnalysisCleanupLease[] = [];
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs(
      [{ variable: "KUNA_SPECS", path: specs }],
      specRead({
        platform: "linux",
        signal: caller.signal,
        retainFailedClose: (owner, resource) => {
          const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
          retained.push(lease);
          return lease;
        },
      }),
    );
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    _tag: "AnalysisCancelledError",
    cleanupIncomplete: true,
    cleanupResources: [specs],
  });
  await retained[0]?.release();
  expect(thrown).toMatchObject({ cleanupIncomplete: false });
});

it("keeps the deadline that stopped a listing when the caller cancels during its close", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-dir-late-cancel-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const caller = new AbortController();
  const originalRead = Dir.prototype.read as (this: Dir) => Promise<unknown>;
  // The 50 ms scan deadline stops the listing first.
  const read = vi
    .spyOn(Dir.prototype, "read")
    .mockImplementationOnce(async function (this: Dir) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return originalRead.call(this);
    } as unknown as typeof Dir.prototype.read);
  // The caller's later cancellation must not replace that timeout.
  const close = failNextDirectoryClose(() => caller.abort());
  const deadline = {
    setting: "REA_KUNA_TIMEOUT_MS" as const,
    ms: 50,
    source: "runtime" as const,
  };
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs([{ variable: "KUNA_SPECS", path: specs }], {
      operation: "kuna:spec-identity",
      deadline,
      budget: Deadline.after(deadline.ms),
      platform: "linux",
      signal: caller.signal,
      retainFailedClose: (owner, resource) =>
        AnalysisCleanupLease.forCloseOwner(owner, resource),
    });
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    read.mockRestore();
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    _tag: "AnalysisTimeoutError",
    cleanupIncomplete: true,
    limit: { setting: "kuna.function_timeout_ms", effective_value: 50 },
  });
});

it("keeps a listing read failure when cancellation arrives during its close", async () => {
  const root = await createTestTempDirectory(
    "rea-kuna-spec-dir-read-fail-cancel-",
  );
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const caller = new AbortController();
  const listingFailed = Object.assign(new Error("spec directory read failed"), {
    code: "EIO",
  });
  const read = vi
    .spyOn(Dir.prototype, "read")
    .mockImplementationOnce(async () => {
      throw listingFailed;
    });
  // The caller cancels while the failed close settles; that must not replace
  // the physical listing failure.
  const close = failNextDirectoryClose(() => caller.abort());
  const retained: AnalysisCleanupLease[] = [];
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs(
      [{ variable: "KUNA_SPECS", path: specs }],
      specRead({
        platform: "linux",
        signal: caller.signal,
        retainFailedClose: (owner, resource) => {
          const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
          retained.push(lease);
          return lease;
        },
      }),
    );
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    read.mockRestore();
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "unavailable",
    cause: listingFailed,
    cleanup: { resources: [specs] },
    cleanupLeases: [retained[0]],
  });
  expect(thrown).not.toHaveProperty("_tag", "AnalysisCancelledError");
  await retained[0]?.release();
});

it("keeps a listing read failure when the deadline arrives during its close", async () => {
  const root = await createTestTempDirectory(
    "rea-kuna-spec-dir-read-fail-timeout-",
  );
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const listingFailed = Object.assign(new Error("spec directory read failed"), {
    code: "EIO",
  });
  const read = vi
    .spyOn(Dir.prototype, "read")
    .mockImplementationOnce(async () => {
      throw listingFailed;
    });
  // The 50 ms scan deadline fires while close is pending. It did not stop
  // the read, so the close failure must keep the listing error.
  const close = vi
    .spyOn(OwnedDirectoryHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedDirectoryHandle) {
      close.mockRestore();
      await new Promise((resolve) => setTimeout(resolve, 150));
      await this.close();
      throw new Error("spec directory close failed");
    });
  const retained: AnalysisCleanupLease[] = [];
  const deadline = {
    setting: "REA_KUNA_TIMEOUT_MS" as const,
    ms: 50,
    source: "runtime" as const,
  };
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs([{ variable: "KUNA_SPECS", path: specs }], {
      operation: "kuna:spec-identity",
      deadline,
      budget: Deadline.after(deadline.ms),
      platform: "linux",
      retainFailedClose: (owner, resource) => {
        const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
        retained.push(lease);
        return lease;
      },
    });
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    read.mockRestore();
    close.mockRestore();
  }
  expect(thrown).toMatchObject({
    name: "ArtifactReaderFailure",
    reason: "unavailable",
    cause: listingFailed,
    cleanup: { resources: [specs] },
    cleanupLeases: [retained[0]],
  });
  expect(thrown).not.toHaveProperty("_tag", "AnalysisTimeoutError");
  await retained[0]?.release();
});

it("binds a specification file close to the lease the hook returned", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-file-close-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const retained: AnalysisCleanupLease[] = [];
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedFileHandle) {
      close.mockRestore();
      await this.close();
      throw new Error("spec file close failed");
    });
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs(
      [{ variable: "KUNA_SPECS", path: specs }],
      specRead({
        platform: "linux",
        retainFailedClose: (owner, resource) => {
          const lease = AnalysisCleanupLease.forCloseOwner(owner, resource);
          retained.push(lease);
          return lease;
        },
      }),
    );
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    close.mockRestore();
  }
  expect(thrown).toMatchObject({ retainedClose: retained[0] });
  if (!(thrown instanceof RegularFileCleanupFailure))
    throw new Error("file close did not fail");
  const classified = kunaFileCleanupError(thrown, "procedure_assembly");
  expect(classified).toMatchObject({
    _tag: "ProviderAdapterError",
    cleanupIncomplete: true,
  });
  await retained[0]?.release();
  expect(classified.cleanupIncomplete).toBe(false);
});

it("clears an installation file-close failure when its owner lease is released", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-install-close-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "spec");
  const parent: RetainedResourceScope = {
    retain: () => undefined,
    run: (operation) => operation(),
  };
  const resources = createKunaResourceScope(parent);
  const close = vi
    .spyOn(OwnedFileHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedFileHandle) {
      close.mockRestore();
      await this.close();
      throw new Error("spec file close failed");
    });
  let thrown: unknown;
  try {
    await identifyKunaExternalSpecs(
      [{ variable: "KUNA_SPECS", path: specs }],
      specRead({
        platform: "linux",
        retainFailedClose: (owner, resource) =>
          resources.owner.retainClose?.(owner, resource) ?? idleLease(),
      }),
    );
  } catch (cause: unknown) {
    thrown = cause;
  } finally {
    close.mockRestore();
  }
  const classified = classifyProviderFailure(
    thrown,
    kunaInstallationDialect(
      "health",
      resources,
      kunaSessionDialect("health").unclassified,
    ),
  );
  expect(classified.cleanupIncomplete).toBe(true);
  const lease =
    thrown instanceof Error &&
    "retainedClose" in thrown &&
    thrown.retainedClose instanceof AnalysisCleanupLease
      ? thrown.retainedClose
      : undefined;
  expect(lease).toBeInstanceOf(AnalysisCleanupLease);
  await lease?.release();
  expect(classified.cleanupIncomplete).toBe(false);
});

it("gives an unidentifiable specification a fresh non-reusable identity", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-unknown-");
  const resolved = absoluteCallerPath("relative/specs");
  const first = await installed(root, { KUNA_SPECS: "relative/specs" });
  const second = await installed(root, { KUNA_SPECS: "relative/specs" });
  expect(first.installation.externalSpecIdentities).toMatchObject([
    {
      variable: "KUNA_SPECS",
      path: resolved,
      status: "unknown",
      reason: "unreadable",
    },
  ]);
  const relative = await identifyKunaExternalSpecs(
    [{ variable: "KUNA_SPECS", path: "relative/specs" }],
    specRead({
      platform: "linux",
      retainFailedClose: () => idleLease(),
    }),
  );
  expect(relative).toMatchObject([
    {
      variable: "KUNA_SPECS",
      path: "relative/specs",
      status: "unknown",
      reason: "not_absolute",
    },
  ]);
  const reused = await identifyKunaExternalSpecs(
    [{ variable: "KUNA_SPECS", path: resolved }],
    specRead({
      platform: "linux",
      committed: first.installation.externalSpecIdentities,
      retainFailedClose: () => idleLease(),
    }),
  );
  expect(reused[0]).toMatchObject({
    status: "unknown",
    reason: "unreadable",
    reuse_fence:
      first.installation.externalSpecIdentities[0]?.status === "unknown"
        ? first.installation.externalSpecIdentities[0].reuse_fence
        : undefined,
  });
  expect(first.installation.externalSpecIdentities[0]).toMatchObject({
    reuse_fence: expect.stringMatching(UUID),
  });
  expect(second.installation.externalSpecIdentities[0]).toMatchObject({
    reuse_fence: expect.stringMatching(UUID),
  });
  const firstFence = first.installation.externalSpecIdentities[0];
  const secondFence = second.installation.externalSpecIdentities[0];
  if (firstFence?.status !== "unknown" || secondFence?.status !== "unknown")
    throw new Error("relative specification was identified");
  expect(secondFence.reuse_fence).not.toBe(firstFence.reuse_fence);
  const target = "ef".repeat(32);
  expect(keyFor(first.installation, target, "program")).not.toBe(
    keyFor(second.installation, target, "program"),
  );
  const { profile: firstProfile, open } = await session(
    "rea-kuna-spec-unknown-a-",
    {},
    { KUNA_SPECS: "relative/specs" },
  );
  const health = await open().execute("health", {});
  expect(health.ok).toBe(true);
  const { profile: secondProfile } = await session(
    "rea-kuna-spec-unknown-b-",
    {},
    { KUNA_SPECS: "relative/specs" },
  );
  expect(firstProfile.parameters.external_specs).toMatchObject([
    {
      variable: "KUNA_SPECS",
      path: resolved,
      status: "unknown",
      reason: "unreadable",
    },
  ]);
  expect(firstProfile.digest).not.toBe(secondProfile.digest);
});

it("leaves the profile and export key unchanged when no specification is selected", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-absent-");
  const { installation } = await installed(root, {});
  expect(installation.configuration.externalSpecs).toEqual([]);
  expect(installation.externalSpecIdentities).toEqual([]);
  const { profile } = await session("rea-kuna-spec-absent-profile-");
  expect(profile.parameters).not.toHaveProperty("external_specs");
  const target = "12".repeat(32);
  expect(keyFor(installation, target, "program")).toBe(
    kunaProjectKey({
      targetSha256: target,
      targetBasename: "program",
      kunaSha256: installation.sha256,
      kunaCommand: installation.configuration.command,
      kunaExecutable: installation.executable,
      kunaVersion: installation.version,
      jobs: installation.configuration.jobs,
      externalSpecs: [],
    }),
  );
});
