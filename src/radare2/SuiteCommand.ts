import { posix, win32 } from "node:path";
import { isWindowsPathLike } from "../process/resolveWindowsProviderExecutable.js";

export const R2_COMMAND_SETTING = "REA_R2_COMMAND";

export interface SuiteCommandIdentity {
  readonly id: string;
  readonly name: string;
  readonly version: null;
}

export interface SuiteCommandRepair {
  readonly provider: string;
  readonly setting: string;
  readonly remediationAction: string;
}

export interface SuiteCommandSpec {
  readonly providerId: string;
  readonly providerName: string;
  readonly defaultCommand: string;
}

export const suiteExecutableFrom = (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform,
  tool: string,
): string => {
  const selected = environment[R2_COMMAND_SETTING];
  if (selected === undefined) return tool;
  if (platform === "win32") {
    if (!isWindowsPathLike(selected)) return tool;
    const extension = win32.extname(selected);
    const drive = /^[A-Za-z]:/u.exec(selected);
    if (drive !== null) {
      const rest = selected.slice(2);
      const restBoundary = Math.max(
        rest.lastIndexOf("\\"),
        rest.lastIndexOf("/"),
      );
      const name = `${tool}${extension}`;
      return restBoundary < 0
        ? `${drive[0]}${name}`
        : `${drive[0]}${rest.slice(0, restBoundary + 1)}${name}`;
    }
    const boundary = Math.max(
      selected.lastIndexOf("\\"),
      selected.lastIndexOf("/"),
    );
    if (boundary < 0) return tool;
    return `${selected.slice(0, boundary + 1)}${tool}${extension}`;
  }
  if (!posix.isAbsolute(selected) && !selected.includes("/")) return tool;
  const boundary = selected.lastIndexOf("/");
  if (boundary < 0) return tool;
  return `${selected.slice(0, boundary + 1)}${tool}`;
};

export const createSuiteCommand = (spec: SuiteCommandSpec) => ({
  identity: {
    id: spec.providerId,
    name: spec.providerName,
    version: null,
  } as const satisfies SuiteCommandIdentity,
  repair: {
    provider: spec.providerId,
    setting: R2_COMMAND_SETTING,
    remediationAction: `Set ${R2_COMMAND_SETTING} to the radare2 installation; REA derives the ${spec.defaultCommand} command from its directory. Otherwise make ${spec.defaultCommand} available on PATH. Check execute permission on the command and search permission on its parent directories before retrying.`,
  } as const satisfies SuiteCommandRepair,
});
