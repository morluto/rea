import { access, stat } from "node:fs/promises";
import { toolSetupRemediation } from "../../domain/toolSetupRemediation.js";
import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { AnalysisCapabilityUnavailableError } from "../../domain/analysisErrorCore.js";
import type { HistoricalCaptureFormatAdapter } from "./HistoricalCaptureFormatAdapter.js";
import { MITMPROXY_CAPTURE_PROVIDER_IDENTITY } from "./CaptureProviderIdentities.js";
import { snapshotEnvironment } from "../../process/snapshotEnvironment.js";
const OPERATION = "inspect_web_network_capture";
const MITMDUMP_REQUIREMENT =
  "Native capture decoding requires an absolute REA_MITMDUMP_COMMAND path to caller-supplied mitmdump 12.3.1; HAR needs no external engine.";
const MITMDUMP_SETUP_REMEDIATION = toolSetupRemediation(
  "mitmproxy",
  "Set REA_MITMDUMP_COMMAND to the absolute path of mitmdump 12.3.1, or supply a HAR capture, which needs no external engine.",
);

/** Native mitmproxy decoding is offline and uses only an explicitly configured Linux tool. */
export class MitmproxyCaptureAdapter implements HistoricalCaptureFormatAdapter {
  readonly format = "mitmproxy";
  readonly identity = MITMPROXY_CAPTURE_PROVIDER_IDENTITY;
  constructor(
    readonly environment: Readonly<NodeJS.ProcessEnv>,
    // The host mitmdump runs on; defaults to the running host.
    readonly platform: NodeJS.Platform = HOST_PLATFORM.platform,
  ) {}
  snapshotConfiguration(): HistoricalCaptureFormatAdapter {
    return new MitmproxyCaptureAdapter(
      snapshotEnvironment(this.environment, this.platform),
      this.platform,
    );
  }
  async command(
    requestPath: string,
    runtimePath: string,
  ): Promise<{ command: string; arguments: readonly string[] }> {
    // No setting makes another host supported, so the host is refused before
    // the configuration is read.
    if (this.platform !== "linux") {
      const reason = `Native mitmproxy capture decoding runs only on Linux; this host is ${this.platform}`;
      throw new AnalysisCapabilityUnavailableError(
        "mitmproxy",
        OPERATION,
        reason,
        {
          userMessage: `${reason}. HAR needs no external engine.`,
          remediationAction: `Decode native mitmproxy captures on a Linux host with REA_MITMDUMP_COMMAND set, or supply a HAR capture; no setting enables native decoding on this host.`,
        },
      );
    }
    const command = this.environment.REA_MITMDUMP_COMMAND;
    if (command === undefined || !isAbsolute(command))
      throw new AnalysisCapabilityUnavailableError(
        "mitmproxy",
        OPERATION,
        MITMDUMP_REQUIREMENT,
        {
          userMessage: MITMDUMP_REQUIREMENT,
          remediationAction: MITMDUMP_SETUP_REMEDIATION,
        },
      );
    try {
      await access(command, constants.R_OK | constants.X_OK);
      if (!(await stat(command)).isFile())
        throw new TypeError("Configured path is not a regular file");
    } catch (cause: unknown) {
      const reason = `Configured mitmdump executable is unavailable: ${command}.`;
      throw new AnalysisCapabilityUnavailableError(
        "mitmproxy",
        OPERATION,
        reason,
        { cause, userMessage: reason },
      );
    }
    return {
      command,
      arguments: [
        "--no-server",
        "-q",
        "--set",
        `confdir=${runtimePath}`,
        "--set",
        `rea_request_path=${requestPath}`,
        "-s",
        fileURLToPath(
          new URL("../../../bridge/mitmproxy/capture.py", import.meta.url),
        ),
      ],
    };
  }
}
