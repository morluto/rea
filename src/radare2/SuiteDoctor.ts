import type {
  DoctorProviderCheck,
  DoctorProviderInspection,
} from "../ports/DoctorProviderInspection.js";
import {
  resolveProviderExecutable,
  resolveWindowsProviderExecutableBounded,
} from "../process/resolveWindowsProviderExecutable.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  execFileOutput,
  execFileOutputFailure,
} from "../process/ExecFileOutput.js";
import { posix, win32 } from "node:path";
import { R2_COMMAND_SETTING, suiteExecutableFrom } from "./SuiteCommand.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import { VERSION_BANNER_TEXT_BYTES } from "../domain/reverseEngineering.js";

const VERSION_TIMEOUT_MS = 10_000;

const EXECUTABLE_SEARCH_SETTINGS = ["PATH", "PATHEXT"] as const;

export interface VersionOutcome {
  readonly ok: boolean;
  readonly code?: string;
  readonly stdout?: string;
  readonly stdoutInvalidUtf8?: boolean;
  readonly stderrInvalidUtf8?: boolean;
}

export interface SuiteDoctorInspectionOptions {
  readonly runVersion?: (command: string) => Promise<VersionOutcome>;
  readonly signal?: AbortSignal;
  readonly platform?: NodeJS.Platform;
}

export interface SuiteDoctorFloor {
  readonly checkName: string;
  readonly code: string;
  readonly major: number;
  readonly minor: number;
  readonly patch?: number;
  readonly remediation: string;
  readonly belowDetail: (version: string) => string;
  readonly unknownDetail: string;
}

export interface SuiteDoctorSpec {
  readonly providerId: string;
  readonly providerName: string;
  readonly defaultCommand: string;
  readonly versionArgs?: readonly string[];
  readonly versionPattern: RegExp;
  readonly checkName: string;
  readonly firstLineVersion?: boolean;
  readonly installRemediation?: string;
  readonly floor?: SuiteDoctorFloor;
}

export interface SuiteDoctor {
  readonly settings: readonly string[];
  readonly settingAffectsProbe: (
    name: string,
    environment: Readonly<Record<string, string | undefined>>,
    platform: NodeJS.Platform,
  ) => boolean;
  readonly parseVersion: (output: string) => string | null;
  readonly inspect: (
    environment: Readonly<NodeJS.ProcessEnv>,
    options?: SuiteDoctorInspectionOptions,
  ) => Promise<DoctorProviderInspection>;
}

export const createSuiteDoctor = (spec: SuiteDoctorSpec): SuiteDoctor => {
  const versionArgs = spec.versionArgs ?? ["-v"];
  const versionFlag = versionArgs.join(" ");
  const installRemediation =
    spec.installRemediation ??
    `Install radare2 (or point ${R2_COMMAND_SETTING} at your radare2 installation); REA never installs it.`;

  const parseVersion = (output: string): string | null => {
    const match = spec.versionPattern.exec(output);
    return match === null ? null : `${match[1]}.${match[2]}.${match[3]}`;
  };

  const settingAffectsProbe = (
    name: string,
    environment: Readonly<Record<string, string | undefined>>,
    platform: NodeJS.Platform,
  ): boolean => {
    if (name === R2_COMMAND_SETTING) return true;
    const command = suiteExecutableFrom(
      environment,
      platform,
      spec.defaultCommand,
    );
    const searchesPath =
      platform === "win32"
        ? !win32.isAbsolute(command) &&
          !command.includes("/") &&
          !command.includes("\\") &&
          win32.parse(command).root === ""
        : !posix.isAbsolute(command) && !command.includes("/");
    if (!searchesPath) {
      if (
        platform === "win32" &&
        name === "PATHEXT" &&
        win32.parse(command).ext === ""
      )
        return true;
      return false;
    }
    return !(name === "PATHEXT" && platform !== "win32");
  };

  const inspection = (
    available: boolean,
    configured: boolean,
    providerVersion: string | null,
    checks: readonly DoctorProviderCheck[],
  ): DoctorProviderInspection => ({
    id: spec.providerId,
    configured,
    available,
    providerVersion,
    registrationEnvironment: {},
    checks,
  });

  const runVersion =
    (
      environment: Readonly<NodeJS.ProcessEnv>,
      options: SuiteDoctorInspectionOptions,
    ) =>
    async (command: string): Promise<VersionOutcome> => {
      if (options.runVersion !== undefined) return options.runVersion(command);
      try {
        const probed = await execFileOutput(command, [...versionArgs], {
          timeout: VERSION_TIMEOUT_MS,
          env: { ...environment },
          stopSignal: "SIGTERM",
          maxBuffer: 64 * 1024,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        return {
          ok: true,
          stdout: probed.stdout,
          ...(probed.stdoutInvalidUtf8 === true
            ? { stdoutInvalidUtf8: true }
            : {}),
          ...(probed.stderrInvalidUtf8 === true
            ? { stderrInvalidUtf8: true }
            : {}),
        };
      } catch (cause) {
        const code = execFileOutputFailure(cause)?.code;
        return {
          ok: false,
          code:
            typeof code === "string"
              ? code
              : code === null || code === undefined
                ? "runtime_failure"
                : String(code),
        };
      }
    };

  const inspect = async (
    environment: Readonly<NodeJS.ProcessEnv>,
    options: SuiteDoctorInspectionOptions = {},
  ): Promise<DoctorProviderInspection> => {
    const platform = options.platform ?? HOST_PLATFORM.platform;
    const configured = environment[R2_COMMAND_SETTING];
    const commandName =
      spec.defaultCommand === "radare2" && configured !== undefined
        ? configured
        : suiteExecutableFrom(environment, platform, spec.defaultCommand);
    const selected =
      platform === "win32"
        ? await resolveWindowsProviderExecutableBounded(
            commandName,
            environment,
          )
        : resolveProviderExecutable(commandName, environment, platform);
    if (!selected.ok) {
      const missing = selected.error.kind === "not_found";
      const expired = selected.error.kind === "expired";
      return inspection(false, configured !== undefined, null, [
        {
          name: spec.checkName,
          ok: false,
          code: missing ? "ENOENT" : expired ? "ETIMEDOUT" : "invalid_pathext",
          detail: missing
            ? `REA did not find ${commandName} on PATH and PATHEXT; it does not search the current directory.`
            : expired
              ? `REA's PATH search for ${commandName} did not finish within its wall clock; a stalled filesystem can hold the scan.`
              : `REA could not search PATH for ${commandName}: PATHEXT entry ${JSON.stringify(selected.error.extension)} is not a filename extension.`,
          remediation: missing
            ? installRemediation
            : expired
              ? `Free the stalled filesystem, or point ${R2_COMMAND_SETTING} at a radare2 installation whose ${spec.defaultCommand} is directly executable.`
              : `Remove ${JSON.stringify(selected.error.extension)} from PATHEXT, or point ${R2_COMMAND_SETTING} at a radare2 installation whose ${spec.defaultCommand} is executable.`,
          classification: "missing_dependency",
        },
      ]);
    }
    const command = selected.value;
    const outcome = await runVersion(environment, options)(command);
    if (!outcome.ok) {
      const missing = outcome.code === "ENOENT";
      return inspection(false, configured !== undefined, null, [
        {
          name: spec.checkName,
          ok: false,
          code: outcome.code ?? null,
          detail: `Unable to run ${command} ${versionFlag}.`,
          remediation: missing
            ? installRemediation
            : `Inspect why ${command} ${versionFlag} fails, then rerun rea doctor.`,
          classification: missing ? "missing_dependency" : "runtime_failure",
        },
      ]);
    }
    const line = (outcome.stdout ?? "").split(/\r?\n/u, 1)[0] ?? "";
    const excerpt = utf8HeadExcerpt(line, VERSION_BANNER_TEXT_BYTES);
    const banner =
      outcome.stdoutInvalidUtf8 === true || outcome.stderrInvalidUtf8 === true
        ? ""
        : excerpt.truncated
          ? ""
          : spec.firstLineVersion === true
            ? line.trim()
            : (outcome.stdout ?? "");
    const version = parseVersion(banner);
    const floor = spec.floor;
    if (floor === undefined) {
      if (version === null)
        return inspection(true, configured !== undefined, null, [
          {
            name: spec.checkName,
            ok: false,
            code: "unreadable_banner",
            detail: `REA could not read a ${spec.providerName} version banner from ${command} ${versionFlag}; the executable may be a wrapper script whose output precedes the banner. Requests whose behavior depends on the release are refused, and the remaining requests run with the version assumed.`,
            remediation: `Inspect what ${command} ${versionFlag} prints, then point ${R2_COMMAND_SETTING} at an installation whose banner identifies the suite.`,
            classification: "config_drift",
          },
        ]);
      return inspection(true, configured !== undefined, version, []);
    }
    const floorFailure =
      version === null
        ? floor.unknownDetail
        : satisfiesFloor(version, floor)
          ? null
          : floor.belowDetail(version);
    return inspection(
      true,
      configured !== undefined,
      version,
      floorFailure === null
        ? []
        : [
            {
              name: floor.checkName,
              ok: false,
              code: floor.code,
              detail: floorFailure,
              remediation: floor.remediation,
              classification: "config_drift",
            },
          ],
    );
  };

  return {
    settings: [R2_COMMAND_SETTING, ...EXECUTABLE_SEARCH_SETTINGS],
    settingAffectsProbe,
    parseVersion,
    inspect,
  };
};

const satisfiesFloor = (version: string, floor: SuiteDoctorFloor): boolean => {
  const [major, minor, patch = 0] = version.split(".").map(Number);
  if (major === undefined || minor === undefined) return false;
  if (major !== floor.major) return major > floor.major;
  if (minor !== floor.minor) return minor > floor.minor;
  const actualPatch = Number.isFinite(patch) ? patch : 0;
  return actualPatch >= (floor.patch ?? 0);
};
