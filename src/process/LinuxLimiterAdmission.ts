import {
  selectArtifactCommandPath,
  type ArtifactCommandPath,
} from "./ArtifactCommandPath.js";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, isAbsolute } from "node:path";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
  cancelledBy,
} from "../domain/analysisErrorCore.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import type { ArtifactAnalysisResources } from "./ArtifactAnalysisResources.js";
import {
  prlimitCeilingArguments,
  type LinuxResourceLimits,
} from "./LinuxResourceLimits.js";

export const PRLIMIT_COMMAND_ENV = "REA_TSHARK_PRLIMIT_COMMAND";
export const linuxLimiterRemediation = (configurationKey: string): string =>
  `Check that ${configurationKey} (default /usr/bin/prlimit) names an absolute, executable util-linux prlimit.`;
export const PCAP_LIMITER_REMEDIATION =
  linuxLimiterRemediation(PRLIMIT_COMMAND_ENV);
export type LimiterProbe = (
  selected: ArtifactCommandPath,
  arguments_: string[],
) => Promise<{
  readonly stdout: string;
  readonly capturedOutput: AnalysisCapturedOutput;
}>;

export const prepareLinuxLimiter = async (admission: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly configurationKey: string;
  readonly subject: string;
  readonly resources: ArtifactAnalysisResources;
  readonly probe: LimiterProbe;
  readonly signal?: AbortSignal | undefined;
  readonly operation: string;
  readonly ceilings: LinuxResourceLimits;
  readonly provider: string;
}): Promise<{
  readonly configured: string;
  readonly command: ArtifactCommandPath;
  readonly limits: LinuxResourceLimits;
  readonly arguments: string[];
}> => {
  const { environment, resources, probe, signal, operation } = admission;
  const { configurationKey } = admission;
  const remediation = linuxLimiterRemediation(configurationKey);
  const configured = environment[configurationKey] ?? "/usr/bin/prlimit";
  let probeFailure: AnalysisError | undefined;
  let capturedOutput: AnalysisCapturedOutput | undefined;
  try {
    if (!isAbsolute(configured))
      throw new Error(`${configurationKey} must be absolute.`);
    const selection = await selectArtifactCommandPath(configured, signal);
    if (!(await stat(selection.resolvedPath)).isFile())
      throw new Error("The selected limiter is not a regular file.");
    await access(selection.resolvedPath, constants.X_OK);
    const readProbe = async (argument: "--version" | "--help") => {
      try {
        const output = await probe(selection, [argument]);
        capturedOutput = output.capturedOutput;
        return output.stdout;
      } catch (cause) {
        if (
          (cause instanceof AnalysisCapabilityUnavailableError ||
            cause instanceof AnalysisOutputError ||
            cause instanceof ProviderAdapterError) &&
          !cause.cleanupIncomplete
        ) {
          probeFailure = cause;
          throw new Error(
            cause instanceof AnalysisOutputError
              ? `The selected limiter produced unreadable ${argument === "--version" ? "version" : "help"} output.`
              : "The selected limiter could not be run.",
            { cause },
          );
        }
        throw cause;
      }
    };
    const version = await readProbe("--version");
    const prefix = `${basename(selection.invocationPath)} from util-linux `;
    if (
      !version.startsWith(prefix) ||
      version.slice(prefix.length).trim() === ""
    )
      throw new Error(
        "The selected limiter did not report a util-linux prlimit version.",
      );
    const help = await readProbe("--help");
    for (const flag of ["--as", "--fsize", "--cpu", "--core"]) {
      if (!new RegExp(`(?:^|\\s)${flag}(?:[=\\[\\s,]|$)`, "u").test(help))
        throw new Error(`The selected limiter does not advertise ${flag}.`);
    }
    const limits = await resources.readLimits(admission.ceilings);
    return {
      configured,
      command: selection,
      limits,
      arguments: prlimitCeilingArguments(limits),
    };
  } catch (cause) {
    if (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined)
      throw cause;
    if (signal?.aborted === true && !(cause instanceof AnalysisError))
      throw cancelledBy(operation, signal);
    if (cause instanceof AnalysisError) throw cause;
    const reason = `Cannot establish the selected Linux resource limiter before ${admission.subject}.`;
    throw new AnalysisCapabilityUnavailableError(
      admission.provider,
      operation,
      reason,
      {
        cause,
        capturedOutput: probeFailure?.capturedOutput ?? capturedOutput,
        diagnostics: {
          ...probeFailure?.diagnostics,
          configuration_key: configurationKey,
          configured,
        },
        userMessage: `${reason} (${errorMessage(cause)}) ${remediation}`,
        remediationAction: remediation,
      },
    );
  }
};
