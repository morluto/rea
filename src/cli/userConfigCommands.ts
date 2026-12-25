import type { Logger } from "pino";
import { z } from "zod";
import { logCliCommand } from "../cliLogging.js";
import { CLI_COMMANDS } from "../contracts/cliCommandNames.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  isRetiredSetting,
  PERSISTED_SETTINGS,
  RETIRED_SETTINGS,
  type PersistedSetting,
  type RetiredSetting,
} from "../config/userConfig.js";
import {
  invalidUserConfigRequest,
  loadUserConfiguration,
  updateUserConfig,
} from "../application/UserConfigurationStore.js";
import { userConfigFilePath } from "../application/UserConfigurationLocation.js";
import { CLI_SINGLE_REPORT_FORMATS } from "./cliOutput.js";
import { registerCliCommand } from "./commandRegistry.js";
import type { CliInstance } from "./types.js";
import { retiredWabtDirectoryGuidance } from "../process/wasmToolsCommand.js";

const RETIRED_SETTING_GUIDANCE: Readonly<Record<RetiredSetting, () => string>> =
  { REA_WABT_BIN_DIRECTORY: retiredWabtDirectoryGuidance };

export const registerUserConfigCommands = (
  cli: CliInstance,
  logger: Logger,
  environment: Readonly<Record<string, string | undefined>>,
): void => {
  registerCliCommand(cli, CLI_COMMANDS.config, {
    description: "Show or persist provider settings in the user config file",
    args: z.object({}),
    options: z.object({
      set: z
        .array(z.string())
        .default([])
        .describe(
          "NAME=VALUE pairs to persist (repeatable); e.g. --set GHIDRA_INSTALL_DIR=/opt/ghidra",
        ),
      unset: z
        .array(z.string())
        .default([])
        .describe("Setting names to remove from the config file (repeatable)"),
      get: z
        .string()
        .optional()
        .describe("Show the value and source for one provider setting"),
    }),
    reportFormats: ({ set, unset }) =>
      set.length > 0 || unset.length > 0
        ? CLI_SINGLE_REPORT_FORMATS
        : undefined,
    run: async ({ options }) =>
      logCliCommand(logger, CLI_COMMANDS.config, async () => {
        const persistable = PERSISTED_SETTINGS as readonly string[];
        const supported = `is not a persistable REA setting; supported: ${persistable.join(", ")}`;
        const rejectSetting = (setting: string, constraint: string): never => {
          throw invalidUserConfigRequest([{ setting, constraint }]);
        };
        if (
          options.get !== undefined &&
          (options.set.length > 0 || options.unset.length > 0)
        ) {
          rejectSetting("--get", "cannot be combined with --set or --unset");
        }
        type EffectiveSetting = {
          value: string;
          source: string;
          retired?: string;
        };
        const effectiveSettings = async (): Promise<
          Record<string, EffectiveSetting>
        > => {
          const read = await loadUserConfiguration(environment);
          if (!read.ok) throw read.error;
          const result: Record<string, EffectiveSetting> = {};
          for (const name of [...persistable, ...RETIRED_SETTINGS]) {
            const value = read.value.environment[name];
            if (value === undefined) continue;
            result[name] = {
              value,
              source: read.value.savedDefaults.has(name) ? "config" : "env",
              ...(isRetiredSetting(name)
                ? { retired: RETIRED_SETTING_GUIDANCE[name]() }
                : {}),
            };
          }
          return result;
        };
        if (options.get !== undefined) {
          if (
            !persistable.includes(options.get) &&
            !isRetiredSetting(options.get)
          ) {
            rejectSetting(options.get, supported);
          }
          const entry = (await effectiveSettings())[options.get];
          if (entry !== undefined) return { setting: options.get, ...entry };
          const platform = HOST_PLATFORM.platform;
          const value =
            options.get === "HOPPER_LAUNCHER_PATH" &&
            (platform === "darwin" || platform === "linux")
              ? (
                  await import("../hopperPaths/HopperLauncherDiscovery.js")
                ).selectedHopperLauncherPath(undefined, platform, environment)
              : null;
          return {
            setting: options.get,
            value,
            source: value === null ? "none" : "auto-detect",
          };
        }
        if (options.set.length > 0 || options.unset.length > 0) {
          const settings: Partial<Record<PersistedSetting, string>> = {};
          for (const pair of options.set) {
            const eq = pair.indexOf("=");
            if (eq <= 0) {
              rejectSetting(pair, "--set expects NAME=VALUE");
            }
            const name = pair.slice(0, eq);
            if (isRetiredSetting(name)) {
              rejectSetting(name, RETIRED_SETTING_GUIDANCE[name]());
            }
            if (!persistable.includes(name)) {
              rejectSetting(name, supported);
            }
            const value = pair.slice(eq + 1);
            if (value.length === 0) {
              rejectSetting(name, "must be a non-empty string");
            }
            settings[name as PersistedSetting] = value;
          }
          for (const name of options.unset) {
            if (!persistable.includes(name) && !isRetiredSetting(name)) {
              rejectSetting(name, supported);
            }
          }
          const path = userConfigFilePath(
            environment as Readonly<NodeJS.ProcessEnv>,
            HOST_PLATFORM.platform,
          );
          const { removed } = await updateUserConfig(
            environment as Readonly<NodeJS.ProcessEnv>,
            settings,
            options.unset as readonly (PersistedSetting | RetiredSetting)[],
          );
          return { path, saved: Object.keys(settings), removed };
        }
        return { settings: await effectiveSettings() };
      }),
  });
};
