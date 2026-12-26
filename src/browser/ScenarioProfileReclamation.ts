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
import {
  RegularFileCleanupFailure,
  withOwnedRegularFile,
} from "../filesystem/OwnedRegularFile.js";
import { readBoundedFileBytes } from "../process/BoundedFileBytes.js";
import { execFileOutput } from "../process/ExecFileOutput.js";
import {
  createSystemProcessOwnershipHost,
  isProcfsPlatform,
  systemProcessOwnershipHost,
} from "../process/ProcessOwnershipObservation.js";
import { ProcessOwnershipIdentityBatchFailure } from "../process/ProcessInspectionCancellation.js";
import type { ProcessOwnershipHost } from "../process/ProcessOwnership.js";
import { processIdentityHasExited } from "../process/ProcessLifecycle.js";

export const SCENARIO_PROFILE_PREFIX = "rea-browser-scenario-";

export const SCENARIO_PROFILE_OWNER_FILE = ".rea-scenario-owner.json";

const OWNER_MARKER_MAX_BYTES = 8 * 1024;
const OWNER_MARKER_READ_TIMEOUT_MS = 2_000;
const MACHINE_IDENTITY_TIMEOUT_MS = 2_000;

const SINGLETON_LOCK = "SingletonLock";
const SINGLETON_COOKIE = "SingletonCookie";
const SINGLETON_SOCKET = "SingletonSocket";
const SINGLETON_ENTRIES = [
  SINGLETON_LOCK,
  SINGLETON_COOKIE,
  SINGLETON_SOCKET,
] as const;

export type ScenarioOwnerIdentityObservation =
  | { readonly state: "readable"; readonly identity: string }
  | { readonly state: "gone" }
  | { readonly state: "unavailable" };

export interface ScenarioProfileOwner {
  readonly schema: 2;
  readonly pid: number;
  readonly created_at: string;
  readonly start_identity: string | undefined;
  readonly host_identity: string | undefined;
  readonly reclaiming?: boolean | undefined;
}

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
    if (!isProcfsPlatform(platform)) return `host:${name}:${machine}`;
    return `host:${name}:pidns:${await readlink("/proc/self/ns/pid")}:${machine}`;
  } catch {
    return undefined;
  }
};

export interface FailedCloseOwner {
  readonly close: () => Promise<void>;
  readonly cleanupResources?: readonly string[] | undefined;
}

const retainFailedInspectionCloses = (
  cause: unknown,
  retain: ((owner: FailedCloseOwner) => void) | undefined,
): void => {
  if (retain === undefined) return;
  const seen = new Set<unknown>();
  const visit = (value: unknown): void => {
    if (seen.has(value)) return;
    seen.add(value);
    if (value instanceof RegularFileCleanupFailure) {
      retain(value.owner);
      return;
    }
    if (value instanceof ProcessOwnershipIdentityBatchFailure) {
      for (const failure of value.failures) visit(failure.cause);
      for (const failure of value.physicalFailures) visit(failure.cause);
    }
  };
  visit(cause);
};

export interface SingletonFileSystem {
  readonly lstat: (path: string) => Promise<Stats>;
  readonly readlink: (path: string) => Promise<string>;
}

const DEFAULT_SINGLETON_FILE_SYSTEM: SingletonFileSystem = {
  lstat,
  readlink,
};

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

const machineIdentity = async (
  platform: NodeJS.Platform,
  signal: AbortSignal | undefined,
  retainFailedClose: ((owner: FailedCloseOwner) => void) | undefined,
): Promise<string | undefined> => {
  try {
    if (isProcfsPlatform(platform)) {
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
      const seconds = /sec = (\d+)/u.exec(stdout)?.[1];
      return seconds === undefined ? undefined : `boot:${seconds}`;
    }
    return undefined;
  } catch {
    return undefined;
  }
};

export const observeScenarioOwnerIdentity = async (
  pid: number,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
  signal?: AbortSignal,
  retainFailedClose?: (owner: FailedCloseOwner) => void,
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
  } catch (cause: unknown) {
    retainFailedInspectionCloses(cause, retainFailedClose);
    return { state: "unavailable" };
  }
};

const nativeLockOwnerIsAlive = async (
  pid: number,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
  retainFailedClose?: (owner: FailedCloseOwner) => void,
): Promise<boolean | undefined> => {
  const observed = await observeScenarioOwnerIdentity(
    pid,
    platform,
    signal,
    retainFailedClose,
  );
  if (observed.state === "gone") return false;
  if (observed.state === "readable") return true;
  return undefined;
};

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
      observeScenarioOwnerIdentity(
        ownerPid,
        platform,
        options.signal,
        options.retainFailedClose,
      ))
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
      return true;
    }
    if (!stats.isSymbolicLink()) return true;
    let target: string;
    try {
      target = await fileSystem.readlink(path);
    } catch {
      return true;
    }
    if (entry === SINGLETON_LOCK) lockTarget = target;
  }
  if (lockTarget === undefined) return true;
  const pid = singletonLockPid(lockTarget, localHostname);
  if (pid === undefined) return true;
  const alive = await isProcessAlive(pid);
  return alive !== false;
};

export interface ScenarioProfileReclamation {
  readonly reclaimed: readonly string[];
  readonly skipped: ReadonlyArray<{
    readonly path: string;
    readonly reason: string;
  }>;
}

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
    readonly retainCleanup?: (lease: AnalysisCleanupLease) => void;
    readonly removeEntry?: (path: string) => Promise<void>;
    readonly beforeRename?: (path: string) => Promise<void>;
  } = {},
): Promise<ScenarioProfileReclamation> => {
  const root = options.root ?? tmpdir();
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const isProcessAlive =
    options.isProcessAlive ??
    ((pid: number) =>
      nativeLockOwnerIsAlive(
        pid,
        platform,
        options.signal,
        options.retainFailedClose,
      ));
  const observeIdentity =
    options.observeIdentity ??
    ((pid: number) =>
      observeScenarioOwnerIdentity(
        pid,
        platform,
        options.signal,
        options.retainFailedClose,
      ));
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
      if (!entry.isDirectory()) continue;
      const path = join(root, entry.name);
      const currentUid = process.getuid?.();
      let verified: Stats;
      try {
        verified = await lstat(path);
      } catch {
        continue;
      }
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
      if (owner.reclaiming !== true) {
        if (owner.start_identity === undefined) {
          skipped.push({ path, reason: "owner identity unknown" });
          continue;
        }
        let observed: ScenarioOwnerIdentityObservation;
        try {
          observed = await observeIdentity(owner.pid);
        } catch (cause: unknown) {
          retainFailedInspectionCloses(cause, options.retainFailedClose);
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
