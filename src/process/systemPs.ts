import { constants } from "node:fs";
import { access } from "node:fs/promises";

export const LINUX_SYSTEM_PS_LOCATIONS = [
  "/bin/ps",
  "/usr/bin/ps",
  "/run/current-system/sw/bin/ps",
] as const;

export const PROCESS_INVENTORY_PS_ARGUMENTS = [
  "-axo",
  "pid=,ppid=,pgid=,uid=,stat=,command=",
] as const;

export type SystemPs =
  | { readonly command: string; readonly source: "system" }
  | { readonly command: "ps"; readonly source: "path" };

export const describeSystemPs = (ps: SystemPs): string =>
  ps.source === "system"
    ? `ps at ${ps.command}`
    : `ps from REA's PATH (none of ${LINUX_SYSTEM_PS_LOCATIONS.join(", ")} is executable)`;

const executableFile = async (path: string): Promise<boolean> => {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export const resolveSystemPs = async (
  platform: NodeJS.Platform,
  {
    linuxLocations = LINUX_SYSTEM_PS_LOCATIONS,
    isExecutable = executableFile,
  }: {
    readonly linuxLocations?: readonly string[];
    readonly isExecutable?: (path: string) => Promise<boolean>;
  } = {},
): Promise<SystemPs> => {
  if (platform === "darwin") return { command: "/bin/ps", source: "system" };
  if (platform === "linux")
    for (const command of linuxLocations)
      if (await isExecutable(command)) return { command, source: "system" };
  return { command: "ps", source: "path" };
};
