import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { expect, it as test, vi } from "vitest";

import { kunaProjectKey } from "../../../../src/kuna/KunaCacheManifest.js";
import type { KunaInstallation } from "../../../../src/kuna/KunaInstallation.js";
import { KunaProjectCache } from "../../../../src/kuna/KunaProjectCache.js";
import { identifyKunaExternalSpecs } from "../../../../src/kuna/KunaSpecIdentity.js";
import { OwnedDirectoryHandle } from "../../../../src/filesystem/OwnedDirectoryHandle.js";
import { createTestTempDirectory } from "../../../fixtures/temporaryDirectory.js";
import { fakeKunaCalls, writeFakeKuna } from "./fakeKuna.js";
import { inspectKunaInstallationOwned } from "./kunaResourceScope.js";
import { withKunaProjectDeadline } from "./kunaProjectRequest.js";
import { session } from "./kunaSessionFixture.js";

const it = test.skipIf(process.platform === "win32");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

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

it("keys the export with the tree present at launch", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-launch-");
  const specs = join(root, "specs");
  const specFile = join(specs, "x.sla");
  await mkdir(specs);
  await writeFile(specFile, "version-a");
  const { installation } = await installed(root, { KUNA_SPECS: specs });
  const recorded = installation.externalSpecIdentities;
  await writeFile(specFile, "version-b");
  const cache = new KunaProjectCache(installation.configuration.cacheRoot, {
    maxBytes: 64 * 1024 ** 2,
  });
  const targetPath = join(root, "program");
  await writeFile(targetPath, "program");
  const targetSha256 = createHash("sha256").update("program").digest("hex");
  try {
    const exported = await cache.build(
      withKunaProjectDeadline({
        installation,
        targetPath,
        targetSha256,
      }),
    );
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(exported.error.message);
    const fresh = await installed(root, { KUNA_SPECS: specs });
    expect(exported.value.manifest.inputs.external_specs).toEqual(
      fresh.installation.externalSpecIdentities,
    );
    expect(exported.value.manifest.inputs.external_specs).not.toEqual(
      recorded,
    );
    expect(exported.value.key).toBe(
      keyFor(fresh.installation, targetSha256, "program"),
    );
    expect(exported.value.key).not.toBe(
      keyFor(
        { ...installation, externalSpecIdentities: recorded },
        targetSha256,
        "program",
      ),
    );
  } finally {
    expect((await cache.close()).ok).toBe(true);
  }
});

it("does not keep a health installation's spec digest after the tree changes", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-after-health-");
  const specs = join(root, "specs");
  const specFile = join(specs, "x.sla");
  await mkdir(specs);
  await writeFile(specFile, "version-a");
  const { profile, open, cacheRoot } = await session(
    "rea-kuna-spec-after-health-session-",
    {},
    { KUNA_SPECS: specs },
  );
  const client = open();
  expect((await client.execute("health", {})).ok).toBe(true);
  await writeFile(specFile, "version-b");
  expect(
    (await client.execute("procedure_assembly", { procedure: "main" })).ok,
  ).toBe(true);
  const [key] = await readdir(join(cacheRoot, "projects"));
  const manifest = JSON.parse(
    await readFile(join(cacheRoot, "projects", key!, "manifest.json"), "utf8"),
  ) as {
    inputs: { external_specs: unknown };
  };
  expect(manifest.inputs.external_specs).toMatchObject([
    { variable: "KUNA_SPECS", path: specs, status: "identified" },
  ]);
  expect(manifest.inputs.external_specs).not.toEqual(
    profile.parameters.external_specs,
  );
});

it("records an unreadable tree as unknown instead of the previous digest", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-unreadable-");
  const specs = join(root, "specs");
  await mkdir(specs);
  await writeFile(join(specs, "x.sla"), "version-a");
  const { installation } = await installed(root, { KUNA_SPECS: specs });
  await rm(specs, { recursive: true });
  const cache = new KunaProjectCache(installation.configuration.cacheRoot, {
    maxBytes: 64 * 1024 ** 2,
  });
  const targetPath = join(root, "program");
  await writeFile(targetPath, "program");
  const targetSha256 = createHash("sha256").update("program").digest("hex");
  try {
    const exported = await cache.build(
      withKunaProjectDeadline({ installation, targetPath, targetSha256 }),
    );
    expect(exported.ok).toBe(true);
    if (!exported.ok) throw new Error(exported.error.message);
    expect(exported.value.manifest.inputs.external_specs).toMatchObject([
      {
        variable: "KUNA_SPECS",
        path: specs,
        status: "unknown",
        reason: "unreadable",
        reuse_fence: expect.stringMatching(UUID),
      },
    ]);
    expect(exported.value.key).not.toBe(
      keyFor(installation, targetSha256, "program"),
    );
  } finally {
    expect((await cache.close()).ok).toBe(true);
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
    {
      platform: "linux",
      maxEntries: 1,
      retainFailedClose: () => undefined,
    },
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
  const retained: { resource: string; close: () => Promise<void> }[] = [];
  const close = vi
    .spyOn(OwnedDirectoryHandle.prototype, "close")
    .mockImplementationOnce(async function (this: OwnedDirectoryHandle) {
      close.mockRestore();
      await this.close();
      throw new Error("spec directory close failed");
    });
  try {
    await expect(
      identifyKunaExternalSpecs([{ variable: "KUNA_SPECS", path: specs }], {
        platform: "linux",
        retainFailedClose: (owner, resource) => {
          retained.push({ resource, close: () => owner.close() });
        },
      }),
    ).rejects.toMatchObject({
      reason: "unavailable",
      cleanup: { resources: [specs] },
    });
  } finally {
    close.mockRestore();
    await Promise.all(retained.map((owner) => owner.close()));
  }
  expect(retained.map((owner) => owner.resource)).toEqual([specs]);
});

it("gives an unidentifiable specification a fresh non-reusable identity", async () => {
  const root = await createTestTempDirectory("rea-kuna-spec-unknown-");
  const first = await installed(root, { KUNA_SPECS: "relative/specs" });
  const second = await installed(root, { KUNA_SPECS: "relative/specs" });
  expect(first.installation.externalSpecIdentities).toMatchObject([
    {
      variable: "KUNA_SPECS",
      path: "relative/specs",
      status: "unknown",
      reason: "not_absolute",
    },
  ]);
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
      path: "relative/specs",
      status: "unknown",
      reason: "not_absolute",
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
