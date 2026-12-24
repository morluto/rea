import {
  assertArtifactCommandPath,
  selectArtifactCommandPath,
  type ArtifactCommandPath,
} from "./ArtifactCommandPath.js";
import { randomUUID } from "node:crypto";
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
import type {
  ArtifactAnalysisResources,
  ArtifactAnalysisRuntime,
} from "./ArtifactAnalysisResources.js";
import { capturedProviderOutput } from "./capturedProviderOutput.js";
import { classifyProviderOutcome } from "./classifyProviderOutcome.js";
import { runOwnedCommand } from "./OwnedCommand.js";
import { providerOutcomeOf } from "./ProviderOutcome.js";
import type { ProviderProcessSnapshot } from "./ProviderProcess.js";
import { fixedAllowanceOptions } from "../domain/fixedAllowanceRemediation.js";
import { producerLimitControl } from "../domain/producerResourceLimits.js";
import {
  prlimitCeilingArguments,
  type LinuxResourceLimits,
} from "./LinuxResourceLimits.js";

export const PRLIMIT_COMMAND_ENV = "REA_TSHARK_PRLIMIT_COMMAND";
export const linuxLimiterRemediation = (configurationKey: string): string =>
  `Check that ${configurationKey} (default /usr/bin/prlimit) names an absolute, executable util-linux prlimit.`;
export const PCAP_LIMITER_REMEDIATION =
  linuxLimiterRemediation(PRLIMIT_COMMAND_ENV);
export const LIMITER_PROBE_LIMITS = {
  command_timeout_ms: 20_000,
  output_bytes: 64 * 1024,
} as const;
export type LimiterProbe = (
  selected: ArtifactCommandPath,
  arguments_: string[],
) => Promise<{
  readonly stdout: string;
  readonly capturedOutput: AnalysisCapturedOutput;
}>;

type Launcher = NonNullable<Parameters<typeof runOwnedCommand>[2]>["launcher"];

export const readLimiterProbeOutput = (
  output: ProviderProcessSnapshot,
  operation: string,
  capturedOutput: AnalysisCapturedOutput,
): Awaited<ReturnType<LimiterProbe>> => {
  const invalidUtf8Streams = [
    ...(output.stdout.invalidUtf8 ? ["stdout"] : []),
    ...(output.stderr.invalidUtf8 ? ["stderr"] : []),
  ];
  if (invalidUtf8Streams.length > 0)
    throw new AnalysisOutputError(
      operation,
      "Limiter output is not valid UTF-8; retained text contains replacement characters.",
      {
        capturedOutput,
        diagnostics: {
          stage: "limiter",
          invalid_utf8_streams: invalidUtf8Streams,
        },
      },
    );
  return { stdout: capturedOutput.stdout, capturedOutput };
};

const limiterProbeFailure = (
  resources: ArtifactAnalysisResources,
  cause: unknown,
  operation: string,
  configurationKey: string,
): unknown => {
  const outcome = providerOutcomeOf(cause);
  if (outcome === undefined) return cause;
  const context = resources.commandContext(
    {
      selected: LIMITER_PROBE_LIMITS,
      defaults: LIMITER_PROBE_LIMITS,
      output: producerLimitControl(
        "output_bytes",
        LIMITER_PROBE_LIMITS.output_bytes,
        LIMITER_PROBE_LIMITS.output_bytes,
      ),
    },
    undefined,
    operation,
  );
  return classifyProviderOutcome(outcome, {
    ...context,
    timeout: { ms: LIMITER_PROBE_LIMITS.command_timeout_ms },
    outputLimit: {
      limits: { output_bytes: LIMITER_PROBE_LIMITS.output_bytes },
      recovery: fixedAllowanceOptions(
        "The Linux resource-limiter probe output allowance",
        "capture",
        {
          limit: LIMITER_PROBE_LIMITS.output_bytes,
          unit: "bytes",
          narrowing: `Set ${configurationKey} to a util-linux prlimit whose version and help output fit the allowance.`,
        },
      ),
    },
  });
};

export const createOwnedLimiterProbe = (owner: {
  readonly resources: ArtifactAnalysisResources;
  readonly runtime: ArtifactAnalysisRuntime;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly launcher?: Launcher | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly operation: string;
  readonly runIdPrefix: string;
  readonly configurationKey: string;
}): LimiterProbe => {
  const { resources, runtime, signal, operation } = owner;
  return async (selected, arguments_) => {
    await assertArtifactCommandPath(selected, operation, { signal });
    const output = await runOwnedCommand(
      {
        command: selected.invocationPath,
        arguments: arguments_,
        cwd: runtime.path,
        expectedCommand: null,
        runId: `${owner.runIdPrefix}-${randomUUID()}`,
        hostEnvironment: { ...owner.environment, LC_ALL: "C", LANG: "C" },
      },
      {
        timeoutMs: LIMITER_PROBE_LIMITS.command_timeout_ms,
        diagnosticBytes: LIMITER_PROBE_LIMITS.output_bytes,
      },
      {
        ...(signal === undefined ? {} : { signal }),
        ...(owner.launcher === undefined ? {} : { launcher: owner.launcher }),
      },
    ).catch((cause: unknown) => {
      resources.retainCommandCleanup(runtime, cause);
      throw limiterProbeFailure(
        resources,
        cause,
        operation,
        owner.configurationKey,
      );
    });
    const probeOutput = capturedProviderOutput(output);
    await assertArtifactCommandPath(selected, operation, {
      capturedOutput: probeOutput,
    });
    return readLimiterProbeOutput(output, operation, probeOutput);
  };
};

export const admitLinuxLimiter = async (admission: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly configurationKey: string;
  readonly subject: string;
  readonly probe: LimiterProbe;
  readonly signal?: AbortSignal | undefined;
  readonly operation: string;
  readonly provider: string;
  readonly settle?: (() => Promise<void>) | undefined;
}): Promise<{
  readonly configured: string;
  readonly command: ArtifactCommandPath;
}> => {
  const { environment, probe, signal, operation } = admission;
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
    await admission.settle?.();
    return { configured, command: selection };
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

export const prepareLinuxLimiter = async (
  admission: Omit<Parameters<typeof admitLinuxLimiter>[0], "settle"> & {
    readonly resources: ArtifactAnalysisResources;
    readonly ceilings: LinuxResourceLimits;
  },
): Promise<{
  readonly configured: string;
  readonly command: ArtifactCommandPath;
  readonly limits: LinuxResourceLimits;
  readonly arguments: string[];
}> => {
  let limits: LinuxResourceLimits | undefined;
  const admitted = await admitLinuxLimiter({
    ...admission,
    settle: async () => {
      limits = await admission.resources.readLimits(admission.ceilings);
    },
  });
  if (limits === undefined) throw new Error("Limiter ceilings were not read.");
  return { ...admitted, limits, arguments: prlimitCeilingArguments(limits) };
};
