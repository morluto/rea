import { posix, win32 } from "node:path";

import { toolSetupRemediation } from "../../domain/toolSetupRemediation.js";
import type { RizinSuiteTool } from "../../domain/rizin/rizinSuite.js";
import type { ProviderVersionProbe } from "../../domain/reverseEngineering.js";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { identifyRizinTool } from "../RizinCommand.js";

export const RIZIN_SUITE_SETTING = "REA_RIZIN_COMMAND";

const EXECUTABLES = {
  "rz-bin": "rz-bin",
  "rz-asm": "rz-asm",
  "rz-hash": "rz-hash",
  "rz-find": "rz-find",
  "rz-diff": "rz-diff",
  "rz-sign": "rz-sign",
  "rz-ax": "rz-ax",
  "rz-gg": "rz-gg",
  "rz-run": "rz-run",
  "rz-ar": "rz-ar",
  rizin: "rizin",
  "rizin-function": "rizin",
} as const satisfies Record<RizinSuiteTool, string>;

export const rizinSuiteExecutable = (
  tool: RizinSuiteTool,
  rizinCommand: string,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): string => {
  const executable = EXECUTABLES[tool];
  if (tool === "rizin" || tool === "rizin-function") return rizinCommand;
  const path = platform === "win32" ? win32 : posix;
  const separated =
    platform === "win32"
      ? rizinCommand.includes("\\") || rizinCommand.includes("/")
      : rizinCommand.includes("/");
  if (!separated) return executable;
  const extension =
    platform === "win32" ? path.extname(rizinCommand) || ".exe" : "";
  const basename = path.basename(rizinCommand);
  const prefix = rizinCommand.slice(0, rizinCommand.length - basename.length);
  return `${prefix}${executable}${extension}`;
};

export const rizinSuiteRepair = (tool: RizinSuiteTool) => {
  const executable = EXECUTABLES[tool];
  const setting = RIZIN_SUITE_SETTING;
  return {
    provider: "rizin",
    setting,
    remediationAction: toolSetupRemediation(
      "rizin",
      tool === "rizin" || tool === "rizin-function"
        ? `Set ${setting} to an installed rizin command. Check execute permission on the command and search permission on its parent directories before retrying.`
        : `Set ${setting} to an installed rizin command so REA can infer ${executable} beside it, or select a rizin command whose directory contains ${executable}. Check execute permission on the command and search permission on its parent directories before retrying.`,
    ),
  };
};

export const rizinSuiteVersionProbe = (
  tool: RizinSuiteTool,
): ProviderVersionProbe => {
  const setting = RIZIN_SUITE_SETTING;
  return {
    arguments: ["-v"],
    identify: (banner) => {
      const identified = identifyRizinTool(banner);
      if (identified === undefined) return undefined;
      if (
        identified.identity.name === "rizin" ||
        identified.identity.name === EXECUTABLES[tool]
      )
        return { identity: identified.identity, limitations: [] };
      return {
        identity: identified.identity,
        limitations: [
          `${setting} selected a Rizin command whose ${EXECUTABLES[tool]} identified itself as ${identified.identity.name} ${identified.identity.version ?? "unknown"}, not Rizin. REA ran it with Rizin's arguments; the output follows that tool's command semantics, which REA has not verified.`,
        ],
      };
    },
    assumedIdentity: `No -v banner identified ${EXECUTABLES[tool]}; the provider name Rizin is assumed from ${setting}, not observed.`,
  };
};
