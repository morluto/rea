import {
  lstat,
  readlink,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import type { Stats, Dirent } from "node:fs";
import { randomUUID } from "node:crypto";
import { hostname as osHostname, tmpdir } from "node:os";
import { join } from "node:path";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { AnalysisCleanupLease } from "../resources/index.js";
import { withOwnedRegularFile } from "../filesystem/OwnedRegularFile.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";
import { execFileOutput } from "../process/ExecFileOutput.js";
import {
  createSystemProcessOwnershipHost,
  systemProcessOwnershipHost,
} from "../process/ProcessOwnershipObservation.js";
import type { ProcessOwnershipHost } from "../process/ProcessOwnership.js";
import { processIdentityHasExited } from "../process/ProcessLifecycle.js";

/** Scenario profile directories REA creates directly inside the temp root. */
export const SCENARIO_PROFILE_PREFIX = "rea-browser-scenario-";

/** Marker the launching REA process writes inside the profile it owns. */
export const SCENARIO_PROFILE_OWNER_FILE = ".rea-scenario-owner.json";

/** Bound the marker before parsing it: it is only a small owner record. */
const OWNER_MARKER_MAX_BYTES = 8 * 1024;
const OWNER_MARKER_READ_TIMEOUT_MS = 2_000;
const MACHINE_IDENTITY_TIMEOUT_MS = 2_000;

/** Singleton entries Chromium creates while a profile is open. */
const SINGLETON_LOCK = "SingletonLock";
const SINGLETON_COOKIE = "SingletonCookie";
const SINGLETON_SOCKET = "SingletonSocket";
const SINGLETON_ENTRIES = [
  SINGLETON_LOCK,
  SINGLETON_COOKIE,
  SINGLETON_SOCKET,
] as const;

/** One observation of the process start identity behind a recorded pid. */
export type ScenarioOwnerIdentityObservation =
  | { readonly state: "readable"; readonly identity: string }
  | { readonly state: "gone" }
  | { readonly state: "unavailable" };

/** What one launching process records, so a later run can prove staleness. */
export interface ScenarioProfileOwner {
  readonly schema: 2;
  readonly pid: number;
  readonly created_at: string;
  /**
   * Native start identity of the owning process. A pid alone cannot survive
   * reuse, so an unavailable identity keeps the profile instead of guessing.
   */
  readonly start_identity: string | undefined;
  /**
   * Host and pid namespace that scoped the recorded process check. A marker
   * from another host or namespace cannot be checked here, so it is kept.
   */
  readonly host_identity: string | undefined;
  /** Set before deletion so an interrupted sweep can resume without a lock. */
  readonly reclaiming?: boolean | undefined;
}

/**
 * Bind process checks to the boot and instance that made them. Hostname alone
 * is not unique across cloned VMs or CI runners, and the initial Linux pid
 * namespace inode is shared by ordinary hosts; a machine-scoped boot fact keeps
 * a shared temporary root from making a remote live profile look stale.
 */
export const observeScenarioOwnerHost = async (
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  signal?: AbortSignal,
  retainFailedClose?: (owner: FailedCloseOwner) => void,
): Promise<string | undefined> => {
  try {
    const name = osHostname();
    if (name === "") return undefined;
    const machine = await machineIdentity(platform, signal, retainFailedClose);
    if (machine === undefined) return undefined;
    if (platform !== "linux") return `host:${name}:${machine}`;
    return `host:${name}:pidns:${await readlink("/proc/self/ns/pid")}:${machine}`;
  } catch {
    return undefined;
  }
};

/** Structural close owner so callers can bind it to their own cleanup lease. */
export interface FailedCloseOwner {
  readonly close: () => Promise<void>;
  readonly cleanupResources?: readonly string[] | undefined;
}

/** Filesystem seam used to inspect Chromium's singleton entries. */
export interface SingletonFileSystem {
  readonly lstat: (path: string) => Promise<Stats>;
  readonly readlink: (path: string) => Promise<string>;
}

const DEFAULT_SINGLETON_FILE_SYSTEM: SingletonFileSystem = {
  lstat,
  readlink,
};

/** Non-ambient platforms are only used by tests; share one host per platform. */
const NON_AMBIENT_OWNERSHIP_HOSTS = new Map<
  NodeJS.Platform,
  ProcessOwnershipHost
>();

const ownershipHostFor = (platform: NodeJS.Platform): ProcessOwnershipHost => {
  if (platform === HOST_PLATFORM.platform) return systemProcessOwnershipHost;
  let host = NON_AMBIENT_OWNERSHIP_HOSTS.get(platform);
  if (host === undefined) {
    host = createSystemProcessOwnershipHost(platform);
    NON_AMBIENT_OWNERSHIP_HOSTS.set(platform, host);
  }
  return host;
};

/** A boot-scoped machine fact, opaque rather than parsed or formatted. */
const machineIdentity = async (
  platform: NodeJS.Platform,
  signal: AbortSignal | undefined,
  retainFailedClose: ((owner: FailedCloseOwner) => void) | undefined,
): Promise<string | undefined> => {
  try {
    if (platform === "linux") {
      const bytes = await withOwnedRegularFile(
        "/proc/sys/kernel/random/boot_id",
        {
          symlinks: "reject",
          ...(signal === undefined ? {} : { signal }),
          ...(retainFailedClose === undefined ? {} : { retainFailedClose }),
        },
        (source) => readBoundedFileBytes(source.handle, 128, { signal }),
      );
      const bootId = bytes?.toString().trim();
      return bootId === undefined || bootId === ""
        ? undefined
        : `boot:${bootId}`;
    }
    if (platform === "darwin") {
      const { stdout } = await execFileOutput(
        "/usr/sbin/sysctl",
        ["-n", "kern.boottime"],
        {
          timeout: MACHINE_IDENTITY_TIMEOUT_MS,
          signal,
        },
      );
      // Keep only the kernel's boot seconds: the trailing date is display
      // output that changes with the caller's time zone on the same boot.
      const seconds = /sec = (\d+)/u.exec(stdout)?.[1];
      return seconds === undefined ? undefined : `boot:${seconds}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

/**
 * Read the owning process's start identity through the shared native reader.
 * The identity is a native generation fact, not formatted process-table text,
 * so locale or clock formatting cannot make a live owner look replaced. A host
 * without a readable native identity keeps its profile instead of guessing.
 */
export const observeScenarioOwnerIdentity = async (
  pid: number,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  signal?: AbortSignal,
): Promise<ScenarioOwnerIdentityObservation> => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { state: "unavailable" };
  try {
    const host = ownershipHostFor(platform);
    if (host.processIdentities === undefined) return { state: "unavailable" };
    const observed = (await host.processIdentities([{ pid }], signal)).get(pid);
    if (observed === undefined) return { state: "unavailable" };
    if (observed.state === "absent" || processIdentityHasExited(observed))
      return { state: "gone" };
    if (observed.state === "readable")
      return { state: "readable", identity: observed.identity };
    return { state: "unavailable" };
  } catch {
    return { state: "unavailable" };
  }
};

/**
 * Native liveness of a published lock owner. `kill(pid, 0)` still succeeds for
 * an unreaped zombie, which cannot hold a profile; the shared identity reader
 * distinguishes zombie/dead. An unreadable identity stays unknown.
 */
const nativeLockOwnerIsAlive = async (
  pid: number,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<boolean | undefined> => {
  const observed = await observeScenarioOwnerIdentity(pid, platform, signal);
  if (observed.state === "gone") return false;
  if (observed.state === "readable") return true;
  return undefined;
};

/**
 * Record the owning process and its start identity before the profile is
 * opened. A profile without a recognized marker is never reclaimed, so an
 * older REA release's directory and any foreign directory stay untouched.
 */
export const writeScenarioProfileOwner = async (
  profilePath: string,
  options: {
    readonly pid?: number;
    readonly now?: () => Date;
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly observeIdentity?: (
      pid: number,
    ) => Promise<ScenarioOwnerIdentityObservation>;
    readonly observeHost?: () => Promise<string | undefined>;
    readonly retainFailedClose?: (owner: FailedCloseOwner) => void;
  } = {},
): Promise<void> => {
  const pid = options.pid ?? process.pid;
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const observed = await (
    options.observeIdentity ??
    ((ownerPid: number) =>
      observeScenarioOwnerIdentity(ownerPid, platform, options.signal))
  )(pid);
  const hostIdentity = await (
    options.observeHost ??
    (() =>
      observeScenarioOwnerHost(
        platform,
        options.signal,
        options.retainFailedClose,
      ))
  )();
  const owner: ScenarioProfileOwner = {
    schema: 2,
    pid,
    created_at: (options.now?.() ?? new Date()).toISOString(),
    start_identity:
      observed.state === "readable" ? observed.identity : undefined,
    host_identity: hostIdentity,
  };
  await writeFile(
    join(profilePath, SCENARIO_PROFILE_OWNER_FILE),
    `${JSON.stringify(owner)}\n`,
    { mode: 0o600 },
  );
};

/**
 * Admit the marker as one bounded regular file. O_NONBLOCK prevents a writer-
 * less named pipe from holding a libuv worker, O_NOFOLLOW prevents following a
 * replacement link, and the deadline bounds the read before JSON parsing.
 */
const readScenarioProfileOwner = async (
  profilePath: string,
  retainFailedClose: ((owner: FailedCloseOwner) => void) | undefined,
): Promise<ScenarioProfileOwner | undefined> => {
  const path = join(profilePath, SCENARIO_PROFILE_OWNER_FILE);
  const signal = AbortSignal.timeout(OWNER_MARKER_READ_TIMEOUT_MS);
  let bytes: Buffer | undefined;
  try {
    bytes = await withOwnedRegularFile(
      path,
      {
        symlinks: "reject",
        signal,
        ...(retainFailedClose === undefined ? {} : { retainFailedClose }),
      },
      (source) =>
        readBoundedFileBytes(source.handle, OWNER_MARKER_MAX_BYTES, { signal }),
    );
  } catch {
    return undefined;
  }
  if (bytes === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const {
      schema,
      pid,
      created_at: createdAt,
      start_identity: startIdentity,
      host_identity: hostIdentity,
      reclaiming,
    } = parsed as Record<string, unknown>;
    if (
      schema !== 2 ||
      typeof pid !== "number" ||
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      typeof createdAt !== "string" ||
      (startIdentity !== undefined && typeof startIdentity !== "string") ||
      typeof hostIdentity !== "string" ||
      (reclaiming !== undefined && typeof reclaiming !== "boolean")
    )
      return undefined;
    return {
      schema: 2,
      pid,
      created_at: createdAt,
      start_identity: startIdentity,
      host_identity: hostIdentity,
      reclaiming,
    };
  } catch {
    return undefined;
  }
};

/**
 * Record that the checks already passed before any child is deleted. A sweep
 * interrupted after the singleton links are gone can then resume instead of
 * treating the remainder as a profile whose browser might still be starting.
 */
const markProfileReclaiming = async (
  profilePath: string,
  owner: ScenarioProfileOwner,
): Promise<boolean> => {
  const marker = join(profilePath, SCENARIO_PROFILE_OWNER_FILE);
  const pending = `${marker}.reclaiming-${randomUUID()}`;
  try {
    await writeFile(
      pending,
      `${JSON.stringify({ ...owner, reclaiming: true })}\n`,
      { mode: 0o600 },
    );
    await rename(pending, marker);
    return true;
  } catch {
    await rm(pending, { force: true }).catch(() => undefined);
    return false;
  }
};

/**
 * The process id Chromium encodes in a SingletonLock target. The target also
 * names the host that published it; a lock from another host cannot be checked
 * with this instance's liveness probe, so it stays unproven.
 */
const singletonLockPid = (
  target: string,
  localHostname: string | undefined,
): number | undefined => {
  const match = /^(.+)-(\d+)$/u.exec(target);
  if (
    match === null ||
    localHostname === undefined ||
    match[1] !== localHostname
  )
    return undefined;
  const pid = Number.parseInt(match[2] ?? "", 10);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
};

/**
 * Whether some process may still hold this profile open. Only SingletonLock
 * carries a process id: SingletonCookie holds an opaque token and
 * SingletonSocket a socket path. Every answer we cannot prove is "yes": a
 * missing lock, a non-link entry, a failed inspection, an unparseable lock
 * target, or a live lock owner keeps the directory.
 */
const profileLockIsHeld = async (
  profilePath: string,
  isProcessAlive: (
    pid: number,
  ) => boolean | undefined | Promise<boolean | undefined>,
  fileSystem: SingletonFileSystem,
  localHostname: string | undefined,
): Promise<boolean> => {
  let lockTarget: string | undefined;
  for (const entry of SINGLETON_ENTRIES) {
    const path = join(profilePath, entry);
    let stats: Stats;
    try {
      stats = await fileSystem.lstat(path);
    } catch (cause: unknown) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      // A failed inspection is not evidence that no browser holds the profile.
      return true;
    }
    // The Windows singleton form is a regular file; a non-link is unproven.
    if (!stats.isSymbolicLink()) return true;
    let target: string;
    try {
      target = await fileSystem.readlink(path);
    } catch {
      return true;
    }
    if (entry === SINGLETON_LOCK) lockTarget = target;
    // Cookie and socket targets are deliberately not parsed as a lock pid.
  }
  // Chromium publishes the lock before it uses a profile. Without one, an
  // interrupted startup may still leave an orphaned browser using the path.
  if (lockTarget === undefined) return true;
  const pid = singletonLockPid(lockTarget, localHostname);
  if (pid === undefined) return true;
  const alive = await isProcessAlive(pid);
  // Unknown (including an unreadable native identity) is never proof of exit.
  return alive !== false;
};

export interface ScenarioProfileReclamation {
  readonly reclaimed: readonly string[];
  readonly skipped: ReadonlyArray<{
    readonly path: string;
    readonly reason: string;
  }>;
}

/**
 * Reclaim scenario profiles an earlier, terminated REA run could not remove.
 * A profile is removed only when it carries this process's own marker, the
 * recorded owner's start identity is proven gone, and Chromium's published
 * singleton lock names a dead process. Every other directory is reported as
 * skipped and left untouched.
 */
export const reclaimStaleScenarioProfiles = async (
  options: {
    readonly root?: string;
    readonly platform?: NodeJS.Platform;
    readonly signal?: AbortSignal;
    readonly isProcessAlive?: (
      pid: number,
    ) => boolean | undefined | Promise<boolean | undefined>;
    readonly observeIdentity?: (
      pid: number,
    ) => Promise<ScenarioOwnerIdentityObservation>;
    readonly observeHost?: () => Promise<string | undefined>;
    readonly singletonFileSystem?: SingletonFileSystem;
    readonly retainFailedClose?: (owner: FailedCloseOwner) => void;
    /** Retain the cleanup owner that joins a removal after the sweep mutates. */
    readonly retainCleanup?: (lease: AnalysisCleanupLease) => void;
    readonly removeEntry?: (path: string) => Promise<void>;
    readonly beforeRename?: (path: string) => Promise<void>;
  } = {},
): Promise<ScenarioProfileReclamation> => {
  const root = options.root ?? tmpdir();
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const isProcessAlive =
    options.isProcessAlive ??
    ((pid: number) => nativeLockOwnerIsAlive(pid, platform, options.signal));
  const observeIdentity =
    options.observeIdentity ??
    ((pid: number) =>
      observeScenarioOwnerIdentity(pid, platform, options.signal));
  const observeHost =
    options.observeHost ??
    (() =>
      observeScenarioOwnerHost(
        platform,
        options.signal,
        options.retainFailedClose,
      ));
  const singletonFileSystem =
    options.singletonFileSystem ?? DEFAULT_SINGLETON_FILE_SYSTEM;
  let localHostname: string | undefined;
  try {
    localHostname = osHostname();
  } catch {
    localHostname = undefined;
  }
  let currentHostIdentity: string | undefined;
  try {
    currentHostIdentity = await observeHost();
  } catch {
    currentHostIdentity = undefined;
  }
  const reclaimed: string[] = [];
  const skipped: Array<{ path: string; reason: string }> = [];
  let removalLease: AnalysisCleanupLease | undefined;
  let finishRemoval: (() => void) | undefined;
  const beginRemoval = (): void => {
    if (removalLease !== undefined) return;
    let settle!: () => void;
    const removalDone = new Promise<void>((resolve) => {
      settle = resolve;
    });
    finishRemoval = settle;
    removalLease = new AnalysisCleanupLease(
      () => removalDone,
      ["browser_profile"],
    );
    options.retainCleanup?.(removalLease);
  };
  const cancellationRequested = (): boolean => options.signal?.aborted === true;
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return { reclaimed, skipped };
  }
  try {
    for (const entry of entries) {
      if (cancellationRequested()) break;
      if (!entry.name.startsWith(SCENARIO_PROFILE_PREFIX)) continue;
      // A symlink is never a directory REA owns, even when it resolves to one.
      if (!entry.isDirectory()) continue;
      const path = join(root, entry.name);
      const currentUid = process.getuid?.();
      let verified: Stats;
      try {
        verified = await lstat(path);
      } catch {
        continue;
      }
      // Bind deletion to this exact directory, never to a path another local
      // user could swap for a symlink into REA's or another user's files.
      if (
        currentUid === undefined ||
        !verified.isDirectory() ||
        verified.uid !== currentUid
      ) {
        skipped.push({ path, reason: "owner directory unproven" });
        continue;
      }
      const owner = await readScenarioProfileOwner(
        path,
        options.retainFailedClose,
      );
      if (owner === undefined) {
        skipped.push({ path, reason: "no owner marker" });
        continue;
      }
      if (
        currentHostIdentity === undefined ||
        owner.host_identity !== currentHostIdentity
      ) {
        skipped.push({ path, reason: "owner host unknown" });
        continue;
      }
      // A marker already in the reclaiming state passed these checks in an
      // earlier sweep, so a missing singleton link cannot strand its remainder.
      if (owner.reclaiming !== true) {
        if (owner.start_identity === undefined) {
          skipped.push({ path, reason: "owner identity unknown" });
          continue;
        }
        let observed: ScenarioOwnerIdentityObservation;
        try {
          observed = await observeIdentity(owner.pid);
        } catch {
          observed = { state: "unavailable" };
        }
        if (observed.state === "unavailable") {
          skipped.push({ path, reason: "owner identity unknown" });
          continue;
        }
        if (
          observed.state === "readable" &&
          observed.identity === owner.start_identity
        ) {
          skipped.push({ path, reason: "owner is live" });
          continue;
        }
        if (
          await profileLockIsHeld(
            path,
            isProcessAlive,
            singletonFileSystem,
            localHostname,
          )
        ) {
          skipped.push({ path, reason: "profile lock is held" });
          continue;
        }
        // Cancellation may stop a sweep only before its first mutation. Once a
        // removal starts, the retained cleanup owner must be able to join it.
        if (cancellationRequested()) break;
        beginRemoval();
        if (!(await markProfileReclaiming(path, owner))) {
          skipped.push({ path, reason: "removal failed" });
          continue;
        }
      } else {
        if (cancellationRequested()) break;
        beginRemoval();
      }
      // Rename before recursive removal: if `rm` fails after deleting the
      // marker, the quarantined directory still carries proof of ownership and
      // a later sweep can retry instead of treating it as a foreign directory.
      // Reuse an existing quarantine name so repeated failures cannot grow the
      // component past the filesystem's name limit.
      const quarantinedAlready = entry.name.includes(".reclaiming-");
      const quarantine = quarantinedAlready
        ? path
        : join(root, `${entry.name}.reclaiming-${randomUUID()}`);
      try {
        await options.beforeRename?.(path);
        if (!quarantinedAlready) await rename(path, quarantine);
      } catch {
        skipped.push({ path, reason: "removal failed" });
        continue;
      }
      let confirmed: Stats;
      try {
        confirmed = await lstat(quarantine);
      } catch {
        skipped.push({ path, reason: "owner directory unproven" });
        continue;
      }
      // The quarantine name is observable and can be swapped after the rename.
      // Only delete children when it still names the same owned directory.
      if (
        !confirmed.isDirectory() ||
        confirmed.uid !== verified.uid ||
        confirmed.dev !== verified.dev ||
        confirmed.ino !== verified.ino
      ) {
        skipped.push({ path, reason: "owner directory unproven" });
        continue;
      }
      try {
        // Delete children first and the owner marker last. If any removal
        // fails, the quarantined tree still carries proof of ownership so the
        // next sweep retries instead of classifying it as unowned.
        const removeEntry =
          options.removeEntry ??
          ((entry: string) =>
            rm(entry, { recursive: true, force: true, maxRetries: 3 }));
        const children = await readdir(quarantine);
        for (const child of children) {
          if (child === SCENARIO_PROFILE_OWNER_FILE) continue;
          await removeEntry(join(quarantine, child));
        }
        await removeEntry(join(quarantine, SCENARIO_PROFILE_OWNER_FILE));
        await rmdir(quarantine);
        reclaimed.push(path);
      } catch {
        skipped.push({ path, reason: "removal failed" });
      }
    }
  } finally {
    finishRemoval?.();
    if (removalLease !== undefined) await removalLease.release();
  }
  return { reclaimed, skipped };
};
