import { execFileOutput } from "../process/ExecFileOutput.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { createSuiteDoctor } from "./SuiteDoctor.js";
import { RIZIN_SUITE_SETTING } from "./suite/rizinSuiteIdentity.js";

export const RIZIN_SESSION_FLOOR = { major: 0, minor: 9, patch: 1 } as const;

const doctor = createSuiteDoctor({
  providerId: "rizin",
  providerName: "Rizin",
  setting: RIZIN_SUITE_SETTING,
  defaultCommand: "rizin",
  versionArgs: ["-v"],
  versionPattern: /\brizin\s+(\d+)\.(\d+)\.(\d+)/u,
  checkName: "rizin-executable",
  installRemediation:
    "Install rizin (or point REA_RIZIN_COMMAND at your executable); REA never installs it. Deep analysis and session tools need rizin >= 0.9.1.",
  floor: {
    checkName: "rizin-supported-floor",
    code: "version_below_supported_floor",
    major: RIZIN_SESSION_FLOOR.major,
    minor: RIZIN_SESSION_FLOOR.minor,
    patch: RIZIN_SESSION_FLOOR.patch,
    remediation:
      "Upgrade rizin to 0.9.1 or newer to use Rizin deep analysis, session and debugger tools.",
    belowDetail: (version) =>
      `rizin ${version} predates the release REA supports (>= 0.9.1); Rizin deep analysis and session tools are unavailable, while one-shot Rizin commands may still work.`,
    unknownDetail:
      "The version output was not recognized; provider version remains unknown.",
  },
});

export const RIZIN_DOCTOR_SETTINGS = doctor.settings;
export const rizinSettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRizinVersion = doctor.parseVersion;
export const inspectRizinProvider = doctor.inspect;

export const probeRizinSessionVersion = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  executable: string,
  signal?: AbortSignal,
  operation: string = "start_rizin_session",
): Promise<Result<null, AnalysisError>> => {
  try {
    const output = await execFileOutput(executable, ["-v"], {
      timeout: 10_000,
      env: { ...environment },
      stopSignal: "SIGTERM",
      maxBuffer: 64 * 1024,
      ...(signal === undefined ? {} : { signal }),
    });
    if (output.stdoutInvalidUtf8 === true || output.stderrInvalidUtf8 === true)
      return err(
        new AnalysisCapabilityUnavailableError(
          "rizin",
          operation,
          "The rizin version output was not readable UTF-8; session tools need a recognizable rizin banner.",
          { retry: "never" },
        ),
      );
    const version = parseRizinVersion(output.stdout);
    if (version === null)
      return err(
        new AnalysisCapabilityUnavailableError(
          "rizin",
          operation,
          "The rizin version output was not recognized; session tools need rizin >= 0.9.1.",
          { retry: "never" },
        ),
      );
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    const floor = RIZIN_SESSION_FLOOR;
    const supported =
      major > floor.major ||
      (major === floor.major &&
        (minor > floor.minor ||
          (minor === floor.minor && patch >= floor.patch)));
    if (supported) return ok(null);
    return err(
      new AnalysisCapabilityUnavailableError(
        "rizin",
        operation,
        `rizin ${version} predates the release REA supports (>= 0.9.1); session tools are unavailable.`,
        { retry: "never" },
      ),
    );
  } catch (cause) {
    if (signal?.aborted) return err(cancelledBy(operation, signal));
    return err(
      new AnalysisCapabilityUnavailableError(
        "rizin",
        operation,
        `Unable to run ${executable} -v: ${cause instanceof Error ? cause.message : "unknown error"}`,
        { cause, retry: "change_first" },
      ),
    );
  }
};
