import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import type { AnalysisCleanupLease } from "../resources/AnalysisCleanupLease.js";
import { phaseGate } from "../../tests/support/lifecycleHarness.js";

import { readWithoutFifoWriter } from "../../tests/fixtures/fifoInput.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  SCENARIO_PROFILE_OWNER_FILE,
  SCENARIO_PROFILE_PREFIX,
  observeScenarioOwnerIdentity,
  reclaimStaleScenarioProfiles,
  writeScenarioProfileOwner,
  type ScenarioOwnerIdentityObservation,
} from "./ScenarioProfileReclamation.js";

const itPosix = it.skipIf(process.platform === "win32");

const LIVE_PID = 4242;
const OWNER_START_IDENTITY = "owner-start-identity";
const STALE_START_IDENTITY = "stale-owner-start-identity";

const onlyLivePid = (pid: number): boolean => pid === LIVE_PID;
const liveOwner = async (): Promise<ScenarioOwnerIdentityObservation> => ({
  state: "readable",
  identity: OWNER_START_IDENTITY,
});
const staleOwner = async (): Promise<ScenarioOwnerIdentityObservation> => ({
  state: "readable",
  identity: STALE_START_IDENTITY,
});
const goneOwner = async (): Promise<ScenarioOwnerIdentityObservation> => ({
  state: "gone",
});
const unavailableOwner =
  async (): Promise<ScenarioOwnerIdentityObservation> => ({
    state: "unavailable",
  });

type ReclaimOptions = NonNullable<
  Parameters<typeof reclaimStaleScenarioProfiles>[0]
>;

const reclaim = (root: string, options: Omit<ReclaimOptions, "root"> = {}) =>
  reclaimStaleScenarioProfiles({
    root,
    isProcessAlive: onlyLivePid,
    observeIdentity: goneOwner,
    ...options,
  });

const profileDirectory = async (
  root: string,
  name: string,
): Promise<string> => {
  const path = join(root, `${SCENARIO_PROFILE_PREFIX}${name}`);
  await mkdir(path, { recursive: true });
  return path;
};

const writeOwner = async (
  path: string,
  pid = 111,
  observeIdentity = staleOwner,
): Promise<void> => writeScenarioProfileOwner(path, { pid, observeIdentity });

const writeChromiumSingletonLinks = async (
  path: string,
  browserPid: number,
  lockHost = hostname(),
): Promise<void> => {
  await symlink(
    `${lockHost}-${String(browserPid)}`,
    join(path, "SingletonLock"),
  );
  await symlink("7876577841782778734", join(path, "SingletonCookie"));
  await symlink(
    "/tmp/org.chromium.Chromium.v0AoRZ/SingletonSocket",
    join(path, "SingletonSocket"),
  );
};

const existing = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

itPosix(
  "reclaims a profile whose owner and published Chromium lock are gone",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-reclaim-");
    const path = await profileDirectory(root, "stale");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([path]);
    expect(result.skipped).toEqual([]);
    await expect(existing(path)).resolves.toBe(false);
  },
);

itPosix(
  "keeps a profile whose owner marker comes from another host",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-foreign-host-");
    const path = await profileDirectory(root, "foreign");
    await writeScenarioProfileOwner(path, {
      observeIdentity: staleOwner,
      observeHost: async () => "host:another-host",
    });
    await writeChromiumSingletonLinks(path, 222);

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "owner host unknown" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "keeps a profile from another boot with the same hostname",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-other-boot-");
    const path = await profileDirectory(root, "other-boot");
    await writeScenarioProfileOwner(path, {
      observeIdentity: staleOwner,
      observeHost: async () => `host:${hostname()}:boot:other-machine`,
    });
    await writeChromiumSingletonLinks(path, 222);

    const result = await reclaim(root, {
      observeHost: async () => `host:${hostname()}:boot:this-machine`,
    });

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "owner host unknown" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "keeps a profile whose Chromium lock was published by another host",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-foreign-lock-");
    const path = await profileDirectory(root, "foreign-lock");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222, "another-host");

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix("keeps a profile whose lock owner cannot be checked", async () => {
  const root = await createTestTempDirectory("rea-scenario-unknown-lock-");
  const path = await profileDirectory(root, "unknown-lock");
  await writeOwner(path);
  await writeChromiumSingletonLinks(path, 222);

  const result = await reclaim(root, { isProcessAlive: () => undefined });

  expect(result.reclaimed).toEqual([]);
  expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
  await expect(existing(path)).resolves.toBe(true);
});

itPosix("keeps a profile whose recorded owner is still live", async () => {
  const root = await createTestTempDirectory("rea-scenario-live-");
  const path = await profileDirectory(root, "live");
  await writeOwner(path, 111, liveOwner);
  await writeChromiumSingletonLinks(path, 222);

  const result = await reclaim(root, { observeIdentity: liveOwner });

  expect(result.reclaimed).toEqual([]);
  expect(result.skipped).toEqual([{ path, reason: "owner is live" }]);
  await expect(existing(path)).resolves.toBe(true);
});

itPosix("treats a reused owner pid as a gone owner", async () => {
  const root = await createTestTempDirectory("rea-scenario-reuse-");
  const path = await profileDirectory(root, "reused");
  await writeOwner(path, LIVE_PID, async () => ({
    state: "readable",
    identity: "original-owner-start",
  }));
  await writeChromiumSingletonLinks(path, 222);

  const result = await reclaim(root, {
    observeIdentity: async () => ({
      state: "readable",
      identity: "unrelated-process-start",
    }),
  });

  expect(result.reclaimed).toEqual([path]);
  await expect(existing(path)).resolves.toBe(false);
});

itPosix(
  "never removes a prefixed directory without this package's owner marker",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-unowned-");
    const path = await profileDirectory(root, "older-release");

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "no owner marker" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix("keeps a profile whose marker carries no start identity", async () => {
  const root = await createTestTempDirectory("rea-scenario-unidentified-");
  const path = await profileDirectory(root, "unknown-start");
  await writeOwner(path, 111, unavailableOwner);
  await writeChromiumSingletonLinks(path, 222);

  const result = await reclaim(root);

  expect(result.reclaimed).toEqual([]);
  expect(result.skipped).toEqual([{ path, reason: "owner identity unknown" }]);
  await expect(existing(path)).resolves.toBe(true);
});

itPosix(
  "keeps a profile when the owner's start identity cannot be observed",
  async () => {
    const root = await createTestTempDirectory(
      "rea-scenario-owner-unreadable-",
    );
    const path = await profileDirectory(root, "unknown-observation");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);

    const result = await reclaim(root, { observeIdentity: unavailableOwner });

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([
      { path, reason: "owner identity unknown" },
    ]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "keeps a profile whose singleton lock names a live process",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-held-");
    const path = await profileDirectory(root, "browser-live");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, LIVE_PID);

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix("keeps a profile whose lock target has no process id", async () => {
  const root = await createTestTempDirectory("rea-scenario-unparsed-");
  const path = await profileDirectory(root, "unparsed-lock");
  await writeOwner(path);
  await symlink("testhost", join(path, "SingletonLock"));

  const result = await reclaim(root);

  expect(result.reclaimed).toEqual([]);
  expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
  await expect(existing(path)).resolves.toBe(true);
});

itPosix(
  "keeps a profile whose auxiliary singleton entry is a regular file",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-file-entry-");
    const path = await profileDirectory(root, "file-entry");
    await writeOwner(path);
    await symlink(`${hostname()}-222`, join(path, "SingletonLock"));
    await writeFile(join(path, "SingletonCookie"), "not a symlink");

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "keeps a profile before Chromium publishes a singleton lock",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-starting-");
    const path = await profileDirectory(root, "browser-starting");
    await writeOwner(path);
    await symlink("7876577841782778734", join(path, "SingletonCookie"));

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "keeps a profile when a singleton entry cannot be inspected",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-inspect-");
    const path = await profileDirectory(root, "inspection-failed");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);
    const failingLock = join(path, "SingletonLock");
    const error = Object.assign(new Error("permission denied"), {
      code: "EACCES",
    });

    const result = await reclaim(root, {
      singletonFileSystem: {
        lstat: (entry) =>
          entry === failingLock ? Promise.reject(error) : lstat(entry),
        readlink,
      },
    });

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "profile lock is held" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "does not block the sweep on a named pipe used as the owner marker",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-fifo-");
    const path = await profileDirectory(root, "pipe-marker");
    await promisify(execFile)("mkfifo", [
      join(path, SCENARIO_PROFILE_OWNER_FILE),
    ]);
    await writeChromiumSingletonLinks(path, 222);

    const outcome = await readWithoutFifoWriter(
      join(path, SCENARIO_PROFILE_OWNER_FILE),
      () => reclaim(root),
    );

    if (outcome.state !== "completed")
      throw new Error("Reclamation blocked on the named pipe marker");
    expect(outcome.result.reclaimed).toEqual([]);
    expect(outcome.result.skipped).toEqual([
      { path, reason: "no owner marker" },
    ]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "keeps a profile whose marker is a symlink instead of a regular file",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-marker-link-");
    const path = await profileDirectory(root, "linked-marker");
    const elsewhere = join(root, "owner.json");
    await writeFile(elsewhere, "{}");
    await symlink(elsewhere, join(path, SCENARIO_PROFILE_OWNER_FILE));
    await writeChromiumSingletonLinks(path, 222);

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([{ path, reason: "no owner marker" }]);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "ignores other prefixes, plain files, and symlinked directories",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-foreign-");
    const foreign = join(root, "playwright-artifacts-1");
    await mkdir(foreign, { recursive: true });
    const marker = join(root, `${SCENARIO_PROFILE_PREFIX}file`);
    await writeFile(marker, "not a directory");
    const target = await profileDirectory(root, "target");
    await writeOwner(target);
    await writeChromiumSingletonLinks(target, 222);
    await symlink(target, join(root, `${SCENARIO_PROFILE_PREFIX}link`));

    const result = await reclaim(root);

    expect(result.reclaimed).toEqual([target]);
    await expect(existing(foreign)).resolves.toBe(true);
    await expect(existing(marker)).resolves.toBe(true);
    await expect(
      existing(join(root, `${SCENARIO_PROFILE_PREFIX}link`)),
    ).resolves.toBe(true);
  },
);

itPosix("keeps ownership when recursive removal fails partway", async () => {
  const root = await createTestTempDirectory("rea-scenario-partial-rm-");
  const path = await profileDirectory(root, "partial");
  await writeOwner(path);
  await writeChromiumSingletonLinks(path, 222);

  const first = await reclaim(root, {
    removeEntry: async () => {
      throw new Error("simulated partial removal");
    },
  });

  expect(first.reclaimed).toEqual([]);
  expect(first.skipped).toEqual([{ path, reason: "removal failed" }]);
  await expect(existing(path)).resolves.toBe(false);
  const quarantined = (await readdir(root)).filter((name) =>
    name.startsWith(SCENARIO_PROFILE_PREFIX),
  );
  expect(quarantined).toHaveLength(1);
  expect(quarantined[0]).toContain(".reclaiming-");
  await expect(
    existing(join(root, quarantined[0]!, SCENARIO_PROFILE_OWNER_FILE)),
  ).resolves.toBe(true);

  const second = await reclaim(root);
  expect(second.reclaimed).toEqual([join(root, quarantined[0]!)]);
  expect(await readdir(root)).toEqual([]);
});

itPosix(
  "resumes a sweep interrupted after the singleton lock was removed",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-interrupted-");
    const path = await profileDirectory(root, "interrupted");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);

    const first = await reclaim(root, {
      removeEntry: async (entry) => {
        await rm(entry, { recursive: true, force: true });
        if (entry.includes("SingletonLock"))
          throw new Error("interrupted after the lock");
      },
    });

    expect(first.reclaimed).toEqual([]);
    const quarantined = (await readdir(root)).find((name) =>
      name.includes(".reclaiming-"),
    );
    expect(quarantined).toBeDefined();
    await expect(
      existing(join(root, quarantined!, "SingletonLock")),
    ).resolves.toBe(false);

    const second = await reclaim(root);
    expect(second.reclaimed).toEqual([join(root, quarantined!)]);
    expect(await readdir(root)).toEqual([]);
  },
);

itPosix("reuses a quarantine name across repeated failures", async () => {
  const root = await createTestTempDirectory("rea-scenario-bounded-name-");
  await profileDirectory(root, "bounded.reclaiming-attempt");
  const path = join(
    root,
    `${SCENARIO_PROFILE_PREFIX}bounded.reclaiming-attempt`,
  );
  await writeOwner(path);
  await writeChromiumSingletonLinks(path, 222);
  const fail = {
    removeEntry: async (): Promise<void> => {
      throw new Error("retry later");
    },
  };

  await reclaim(root, fail);
  const firstNames = await readdir(root);
  await reclaim(root, fail);
  expect(await readdir(root)).toEqual(firstNames);
});

itPosix(
  "does not delete through a directory swapped for a symlink",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-symlink-swap-");
    const victim = await createTestTempDirectory("rea-scenario-swap-victim-");
    await writeFile(join(victim, "keep.txt"), "keep");
    const path = await profileDirectory(root, "swapped");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);

    const result = await reclaim(root, {
      beforeRename: async (profile) => {
        await rm(profile, { recursive: true, force: true });
        await symlink(victim, profile);
      },
    });

    expect(result.reclaimed).toEqual([]);
    expect(result.skipped).toEqual([
      { path, reason: "owner directory unproven" },
    ]);
    await expect(existing(join(victim, "keep.txt"))).resolves.toBe(true);
  },
);

itPosix("removes the owner marker after every other entry", async () => {
  const root = await createTestTempDirectory("rea-scenario-last-marker-");
  const path = await profileDirectory(root, "last-marker");
  await writeOwner(path);
  await writeChromiumSingletonLinks(path, 222);
  const removed: string[] = [];

  const result = await reclaim(root, {
    removeEntry: async (entry) => {
      removed.push(entry);
      await rm(entry, { recursive: true, force: true });
    },
  });

  expect(result.reclaimed).toEqual([path]);
  expect(removed.length).toBeGreaterThan(1);
  expect(removed.at(-1)).toContain(SCENARIO_PROFILE_OWNER_FILE);
});

itPosix(
  "reclaims a profile owned by a process that really exited",
  async () => {
    const root = await createTestTempDirectory("rea-scenario-real-");
    const path = await profileDirectory(root, "exited-owner");
    await observeScenarioOwnerIdentity(process.pid);
    const child = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      {
        stdio: "ignore",
      },
    );
    const pid = child.pid;
    if (pid === undefined) throw new Error("Expected a child process id");
    const observed = await observeScenarioOwnerIdentity(pid);
    expect(observed.state).toBe("readable");
    if (observed.state !== "readable")
      throw new Error("Expected a readable owner identity");
    child.kill("SIGKILL");
    await once(child, "exit");
    await writeOwner(path, pid, async () => observed);
    await writeChromiumSingletonLinks(path, pid);

    const result = await reclaimStaleScenarioProfiles({ root });

    expect(result.reclaimed).toEqual([path]);
    expect(result.skipped).toEqual([]);
  },
);

itPosix("keeps a profile this process owns", async () => {
  const root = await createTestTempDirectory("rea-scenario-self-");
  const path = await profileDirectory(root, "self");
  await writeScenarioProfileOwner(path);
  await writeChromiumSingletonLinks(path, 222);

  const result = await reclaimStaleScenarioProfiles({ root });

  expect(result.reclaimed).toEqual([]);
  expect(result.skipped).toEqual([{ path, reason: "owner is live" }]);
  await expect(existing(path)).resolves.toBe(true);
});

itPosix(
  "stops before the first mutation when cancellation arrives during the owner check",
  async () => {
    const root = await createTestTempDirectory(
      "rea-scenario-cancel-before-mutation-",
    );
    const path = await profileDirectory(root, "cancelled-before-mutation");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);
    const before = (await readdir(path)).sort();
    const controller = new AbortController();
    const identityGate = phaseGate<void, ScenarioOwnerIdentityObservation>();
    const leases: AnalysisCleanupLease[] = [];
    const pending = reclaim(root, {
      signal: controller.signal,
      isProcessAlive: () => false,
      observeIdentity: () => identityGate.hold(),
      retainCleanup: (lease) => leases.push(lease),
    });

    await identityGate.reached(pending, "owner identity");
    controller.abort();
    identityGate.release({ state: "gone" });
    const result = await pending;

    expect(result).toEqual({ reclaimed: [], skipped: [] });
    expect(leases).toEqual([]);
    expect((await readdir(path)).sort()).toEqual(before);
    await expect(existing(path)).resolves.toBe(true);
  },
);

itPosix(
  "retains a cleanup owner for a removal that started before cancellation",
  async () => {
    const root = await createTestTempDirectory(
      "rea-scenario-cancel-during-removal-",
    );
    const path = await profileDirectory(root, "cancelled-during-removal");
    await writeOwner(path);
    await writeChromiumSingletonLinks(path, 222);
    const controller = new AbortController();
    const renameGate = phaseGate();
    const leases: AnalysisCleanupLease[] = [];
    const pending = reclaim(root, {
      signal: controller.signal,
      isProcessAlive: () => false,
      beforeRename: async () => {
        await renameGate.hold();
      },
      retainCleanup: (lease) => leases.push(lease),
    });

    await renameGate.reached(pending, "before rename");
    expect(leases).toHaveLength(1);
    expect(leases[0]!.cleanupResources).toEqual(["browser_profile"]);
    const owner = JSON.parse(
      await readFile(join(path, SCENARIO_PROFILE_OWNER_FILE), "utf8"),
    ) as { reclaiming?: boolean };
    expect(owner.reclaiming).toBe(true);
    controller.abort();
    renameGate.release();

    await expect(leases[0]!.release()).resolves.toBeUndefined();
    const result = await pending;
    expect(result).toEqual({ reclaimed: [path], skipped: [] });
    await expect(existing(path)).resolves.toBe(false);
    expect(leases[0]!.released).toBe(true);
  },
);
