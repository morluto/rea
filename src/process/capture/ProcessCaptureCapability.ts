import { tmpdir } from "node:os";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";
import { err, ok } from "../../domain/result.js";
import { isRecord } from "../../kernel/isRecord.js";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { prepareProcessOwnershipInspection } from "../ProcessOwnershipObservation.js";

export type ProcessCaptureCapability =
  | { readonly available: true; readonly backend: "node-pty" }
  | {
      readonly available: false;
      readonly backend: "node-pty";
      readonly reason: string;
    };

const linuxPtyRecovery =
  "Run REA on a glibc-based Linux distribution or on macOS.";

const reportsGlibcRuntime = (readReport: () => object): boolean => {
  try {
    const report = readReport();
    return (
      isRecord(report) &&
      isRecord(report.header) &&
      typeof report.header.glibcVersionCompiler === "string" &&
      report.header.glibcVersionCompiler.length > 0 &&
      typeof report.header.glibcVersionRuntime === "string" &&
      report.header.glibcVersionRuntime.length > 0
    );
  } catch {
    return false;
  }
};

let linuxRuntimeUsesGlibc: boolean | undefined;

const processCaptureHostUnavailableReason = (
  platform: NodeJS.Platform,
  readRuntimeReport?: () => object,
): string | undefined => {
  if (platform === "win32")
    return "Windows PTY process capture is unavailable because this adapter does not yet verify descendant cleanup. Use Linux (including WSL for Linux commands) or macOS. Reinstalling the PTY backend does not enable native Windows capture.";
  if (platform !== "linux" && platform !== "darwin")
    return `Process capture does not support ${platform}. Use Linux or macOS to capture a new scenario. You can still compare saved captures here.`;
  if (
    platform === "linux" &&
    (HOST_PLATFORM.platform === "linux" || readRuntimeReport !== undefined)
  ) {
    // The bundled PTY requires glibc. Loading a compatibility shim does not
    // establish that the native fork is safe on a non-glibc runtime.
    const usesGlibc =
      readRuntimeReport === undefined
        ? (linuxRuntimeUsesGlibc ??= reportsGlibcRuntime(() =>
            process.report.getReport(),
          ))
        : reportsGlibcRuntime(readRuntimeReport);
    if (!usesGlibc)
      return `Linux PTY process capture requires a Node.js runtime linked against glibc. ${linuxPtyRecovery}`;
  }
  return undefined;
};

/** Use the same host admission for probing, dry runs and capture. */
export const processCaptureHostRefusal = (
  platform: NodeJS.Platform,
  readRuntimeReport?: () => object,
): AnalysisCapabilityUnavailableError | undefined => {
  const reason = processCaptureHostUnavailableReason(
    platform,
    readRuntimeReport,
  );
  if (reason === undefined) return undefined;
  return new AnalysisCapabilityUnavailableError(
    "rea-process",
    "capture_process_scenario",
    reason,
    {
      userMessage: reason,
      ...(platform === "linux" ? { remediationAction: linuxPtyRecovery } : {}),
    },
  );
};

/** Dependencies that make the native PTY probe's host boundary testable. */
export interface ProcessCaptureProbeOptions {
  readonly platform?: NodeJS.Platform;
  readonly readRuntimeReport?: () => object;
  readonly loadPty?: () => Promise<
    Pick<typeof import("@lydell/node-pty"), "spawn">
  >;
  readonly prepareOwnershipInspector?: () => Promise<void>;
}

/** Probe the native PTY seam and explain loader failures at their source. */
const processCaptureProbeFailureReason = (cause: unknown): string => {
  const error = cause instanceof Error ? cause : new Error(String(cause));
  const code = "code" in error ? String(error.code) : "";
  const diagnostic = error.message;
  if (
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND" ||
    (error.cause instanceof Error &&
      "code" in error.cause &&
      error.cause.code === "MODULE_NOT_FOUND") ||
    /cannot find module|cannot find package/iu.test(diagnostic)
  )
    return `the native PTY module is missing (${diagnostic}); reinstall REA for this host with optional dependencies enabled (for a source checkout, run npm ci)`;
  if (
    /NODE_MODULE_VERSION|compiled against a different Node\.js version|module version mismatch/iu.test(
      diagnostic,
    )
  )
    return `the native PTY module is incompatible with this Node.js runtime (${diagnostic}); reinstall REA for this host and active Node.js version with optional dependencies enabled (for a source checkout, run npm ci after selecting that Node.js version)`;
  if (code === "ERR_DLOPEN_FAILED")
    return `the native PTY library failed to load (${diagnostic}); check the loader error, then reinstall REA for this host with optional dependencies enabled (for a source checkout, run npm ci)`;
  return `the native PTY probe failed (${diagnostic}); check the reported operating-system or process-startup error and reinstall REA for this host with optional dependencies enabled if the native binary is missing`;
};

/** Importing the native binding checks the installation without starting a shell. */
export const loadProcessCapturePty = async (
  load: NonNullable<ProcessCaptureProbeOptions["loadPty"]> = () =>
    import("@lydell/node-pty"),
) => {
  try {
    return ok(await load());
  } catch (cause: unknown) {
    const reason = processCaptureProbeFailureReason(cause);
    return err(
      new AnalysisCapabilityUnavailableError(
        "rea-process",
        "capture_process_scenario",
        reason,
        {
          cause,
          userMessage: reason,
          remediationAction:
            "Reinstall REA for this platform, architecture and Node.js version with optional dependencies enabled, then restart REA.",
          retry: "change_first",
        },
      ),
    );
  }
};

/** Probe the actual native PTY seam instead of inferring support from the OS name. */
export const probeProcessCaptureCapability = async (
  options: ProcessCaptureProbeOptions = {},
): Promise<ProcessCaptureCapability> => {
  const platform = options.platform ?? HOST_PLATFORM.platform;
  const unavailableReason = processCaptureHostUnavailableReason(
    platform,
    options.readRuntimeReport,
  );
  if (unavailableReason !== undefined)
    return {
      available: false,
      backend: "node-pty",
      reason: unavailableReason,
    };
  if (platform === "darwin") {
    try {
      await (
        options.prepareOwnershipInspector ?? prepareProcessOwnershipInspection
      )();
    } catch (cause: unknown) {
      return {
        available: false,
        backend: "node-pty",
        reason:
          cause instanceof Error
            ? cause.message
            : "macOS process ownership inspection could not be prepared",
      };
    }
  }
  const pty = await loadProcessCapturePty(options.loadPty);
  if (!pty.ok)
    return { available: false, backend: "node-pty", reason: pty.error.reason };
  try {
    const terminal = pty.value.spawn("/bin/sh", ["-c", "exit 0"], {
      cwd: tmpdir(),
      env: { HOME: tmpdir(), TERM: "xterm-256color" },
      cols: 80,
      rows: 24,
      name: "xterm-256color",
    });
    await new Promise<void>((resolveExit) =>
      terminal.onExit(() => resolveExit()),
    );
    return { available: true, backend: "node-pty" };
  } catch (cause: unknown) {
    return {
      available: false,
      backend: "node-pty",
      reason: processCaptureProbeFailureReason(cause),
    };
  }
};
