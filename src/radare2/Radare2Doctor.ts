import { execFileOutput } from "../process/ExecFileOutput.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisCapabilityUnavailableError } from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";
import { createSuiteDoctor } from "./SuiteDoctor.js";

export const RADARE2_SESSION_FLOOR = { major: 6, minor: 1, patch: 0 } as const;

const doctor = createSuiteDoctor({
  providerId: "radare2",
  providerName: "Radare2",
  defaultCommand: "radare2",
  versionArgs: ["-version"],
  versionPattern: /\bradare2\s+(\d+)\.(\d+)\.(\d+)/u,
  checkName: "radare2-executable",
  installRemediation:
    "Install radare2 (or point REA_R2_COMMAND at your executable); REA never installs it. Session tools additionally need radare2 >= 6.1.0.",
  floor: {
    checkName: "radare2-supported-floor",
    code: "version_below_supported_floor",
    major: RADARE2_SESSION_FLOOR.major,
    minor: RADARE2_SESSION_FLOOR.minor,
    patch: RADARE2_SESSION_FLOOR.patch,
    remediation:
      "Upgrade radare2 to 6.1.0 or newer to use start_radare2_session and radare2_command.",
    belowDetail: (version) =>
      `radare2 ${version} predates the release REA supports (>= 6.1.0); session tools are unavailable, one-shot commands still work.`,
    unknownDetail:
      "The version output was not recognized; provider version remains unknown.",
  },
});

export const RADARE2_DOCTOR_SETTINGS = doctor.settings;
export const radare2SettingAffectsProbe = doctor.settingAffectsProbe;
export const parseRadare2Version = doctor.parseVersion;
export const inspectRadare2Provider = doctor.inspect;

export const probeRadare2SessionVersion = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  executable: string,
  signal?: AbortSignal,
  operation: string = "start_radare2_session",
): Promise<Result<null, AnalysisError>> => {
  try {
    const output = await execFileOutput(executable, ["-version"], {
      timeout: 10_000,
      env: { ...environment },
      stopSignal: "SIGTERM",
      maxBuffer: 64 * 1024,
      ...(signal === undefined ? {} : { signal }),
    });
    if (output.stdoutInvalidUtf8 === true || output.stderrInvalidUtf8 === true)
      return err(
        new AnalysisCapabilityUnavailableError(
          "radare2",
          operation,
          "The radare2 version output was not readable UTF-8; session tools need a recognizable radare2 banner.",
          { retry: "never" },
        ),
      );
    const version = parseRadare2Version(output.stdout);
    if (version === null)
      return err(
        new AnalysisCapabilityUnavailableError(
          "radare2",
          operation,
          "The radare2 version output was not recognized; session tools need radare2 >= 6.1.0.",
          { retry: "never" },
        ),
      );
    const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
    const floor = RADARE2_SESSION_FLOOR;
    const supported =
      major > floor.major ||
      (major === floor.major &&
        (minor > floor.minor ||
          (minor === floor.minor && patch >= floor.patch)));
    if (supported) return ok(null);
    return err(
      new AnalysisCapabilityUnavailableError(
        "radare2",
        operation,
        `radare2 ${version} predates the release REA supports (>= 6.1.0); session tools are unavailable.`,
        { retry: "never" },
      ),
    );
  } catch (cause) {
    return err(
      new AnalysisCapabilityUnavailableError(
        "radare2",
        operation,
        `Unable to run ${executable} -version: ${cause instanceof Error ? cause.message : "unknown error"}`,
        { cause, retry: "change_first" },
      ),
    );
  }
};
