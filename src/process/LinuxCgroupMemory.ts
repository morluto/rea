import { open } from "node:fs/promises";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { posix } from "node:path";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import {
  RegularFileCleanupFailure,
  withOwnedFileHandle,
} from "../filesystem/OwnedRegularFile.js";

export interface LinuxCgroupMemoryState {
  readonly path: string;
  readonly oomKills: number;
  readonly memoryMax: number | "max" | null;
}

interface LinuxCgroup2Mount {
  readonly root: string;
  readonly mountPoint: string;
}

const KERNEL_FILE_BYTES = 16 * 1024;
const MOUNT_INFO_BYTES = 4 * 1024 * 1024;

const decodeKernelPath = (raw: string): string | undefined => {
  try {
    return decodeStrictUtf8(Buffer.from(raw, "latin1"), "preserve");
  } catch {
    return undefined;
  }
};

const parseLinuxCgroupV2Path = (value: Buffer): string | undefined => {
  let path: string | undefined;
  for (const line of value.toString("latin1").split("\n")) {
    if (!line.startsWith("0::")) continue;
    if (path !== undefined) return undefined;
    path = line.slice(3);
  }
  if (path === undefined || !path.startsWith("/")) return undefined;
  return path.split("/").includes("..") ? undefined : decodeKernelPath(path);
};

const parseLinuxCgroupOomKills = (value: string): number | undefined => {
  let count: number | undefined;
  for (const line of value.split("\n")) {
    const match = /^oom_kill ([0-9]+)$/u.exec(line);
    if (match === null) continue;
    if (count !== undefined) return undefined;
    count = Number(match[1]);
  }
  return count !== undefined && Number.isSafeInteger(count) ? count : undefined;
};

const parseLinuxCgroupMemoryMax = (
  value: string,
): number | "max" | undefined => {
  const token = value.trim();
  if (token === "max") return "max";
  if (!/^[0-9]+$/u.test(token)) return undefined;
  const bytes = Number(token);
  return Number.isSafeInteger(bytes) ? bytes : undefined;
};

const mountInfoField = (value: string): string =>
  value.replace(/\\([0-7]{3})/gu, (_match, code: string) =>
    String.fromCharCode(Number.parseInt(code, 8)),
  );

const parseLinuxCgroup2Mounts = (value: Buffer): readonly LinuxCgroup2Mount[] =>
  value
    .toString("latin1")
    .split("\n")
    .flatMap((line) => {
      const fields = line.split(" ");
      const separator = fields.indexOf("-");
      const root = fields[3];
      const mountPoint = fields[4];
      if (
        separator < 6 ||
        fields[separator + 1] !== "cgroup2" ||
        root === undefined ||
        mountPoint === undefined
      )
        return [];
      const decodedRoot = decodeKernelPath(root);
      const decodedMountPoint = decodeKernelPath(mountPoint);
      return decodedRoot === undefined || decodedMountPoint === undefined
        ? []
        : [
            {
              root: mountInfoField(decodedRoot),
              mountPoint: mountInfoField(decodedMountPoint),
            },
          ];
    });

const linuxCgroupDirectory = (
  mounts: readonly LinuxCgroup2Mount[],
  path: string,
): string | undefined => {
  let selected:
    | { readonly mount: LinuxCgroup2Mount; readonly rest: string }
    | undefined;
  for (const mount of mounts) {
    const rest =
      mount.root === "/"
        ? path
        : path === mount.root
          ? "/"
          : path.startsWith(`${mount.root}/`)
            ? path.slice(mount.root.length)
            : undefined;
    if (rest === undefined) continue;
    if (
      selected === undefined ||
      mount.root.length > selected.mount.root.length
    )
      selected = { mount, rest };
  }
  return selected === undefined
    ? undefined
    : posix.resolve(selected.mount.mountPoint, `.${selected.rest}`);
};

export const readLinuxCgroupMemoryState = async (
  options: {
    readonly platform?: NodeJS.Platform;
    readonly procCgroupPath?: string;
    readonly procMountInfoPath?: string;
    readonly retainFailedClose?: (path: string, owner: OwnedFileHandle) => void;
  } = {},
): Promise<LinuxCgroupMemoryState | undefined> => {
  if ((options.platform ?? HOST_PLATFORM.platform) !== "linux")
    return undefined;
  const membership = await readKernelFile(
    options.procCgroupPath ?? "/proc/self/cgroup",
    undefined,
    options.retainFailedClose,
  );
  const path =
    membership === undefined ? undefined : parseLinuxCgroupV2Path(membership);
  if (path === undefined) return undefined;
  const mountInfo = await readKernelFile(
    options.procMountInfoPath ?? "/proc/self/mountinfo",
    MOUNT_INFO_BYTES,
    options.retainFailedClose,
  );
  const group =
    mountInfo === undefined
      ? undefined
      : linuxCgroupDirectory(parseLinuxCgroup2Mounts(mountInfo), path);
  if (group === undefined) return undefined;
  const events = await readKernelFile(
    posix.join(group, "memory.events"),
    undefined,
    options.retainFailedClose,
  );
  const oomKills =
    events === undefined
      ? undefined
      : parseLinuxCgroupOomKills(events.toString("utf8"));
  if (oomKills === undefined) return undefined;
  const limit = await readKernelFile(
    posix.join(group, "memory.max"),
    undefined,
    options.retainFailedClose,
  );
  return {
    path,
    oomKills,
    memoryMax:
      limit === undefined
        ? null
        : (parseLinuxCgroupMemoryMax(limit.toString("utf8")) ?? null),
  };
};

const readKernelFile = async (
  path: string,
  maxBytes = KERNEL_FILE_BYTES,
  retainFailedClose?: (path: string, owner: OwnedFileHandle) => void,
): Promise<Buffer | undefined> => {
  try {
    return await withOwnedFileHandle(
      path,
      new OwnedFileHandle(await open(path, "r")),
      retainFailedClose === undefined
        ? {}
        : { retainFailedClose: (owner) => retainFailedClose(path, owner) },
      async (handle) => {
        const buffer = Buffer.alloc(maxBytes + 1);
        let length = 0;
        for (;;) {
          const { bytesRead } = await handle.read(
            buffer,
            length,
            buffer.length - length,
            null,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
          if (length > maxBytes) return undefined;
        }
        return buffer.subarray(0, length);
      },
    );
  } catch (cause: unknown) {
    if (
      cause instanceof RegularFileCleanupFailure &&
      cause.retention.kind !== "callback_returned"
    )
      throw cause;
    return undefined;
  }
};
