import { MAX_NODE_TIMER_DELAY_MS } from "../domain/analysisResourceLimits.js";
import {
  ASK_BEFORE_INSTALLING,
  EXTERNAL_TOOL_ABOUT,
} from "../domain/toolSetupRemediation.js";
import { analysisSettingLimit } from "../domain/analysisSettingDefinitions.js";
import {
  ArtifactReaderFailure,
  artifactFilePrimaryFacts,
} from "../resources/index.js";
import { utf8HeadExcerpt } from "../domain/utf8HeadExcerpt.js";
import type { ProviderProcessSnapshot } from "../process/ProviderProcess.js";
import { capturedProviderOutput } from "../process/capturedProviderOutput.js";
import type {
  AnalysisCapturedOutput,
  AnalysisErrorOptions,
} from "../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisResourceConstraintError,
  AnalysisCapabilityUnavailableError,
} from "../domain/analysisErrorCore.js";
import { hostRangeErrorKind } from "../domain/parseFailure.js";
import type { ProviderOutcome } from "../process/ProviderOutcome.js";
import type { ProviderFailureDialect } from "../providers/classifyProviderFailure.js";
import {
  RuntimeControlUnavailableError,
  runtimeControlCapabilityError,
} from "../domain/runtimeControlUnavailableError.js";
import { WasmAdmissionError } from "./WasmAdmissionError.js";
import type { AnalysisControlLimit } from "../domain/analysisSettings.js";
import {
  DEFAULT_WASM_COMMAND_TIMEOUT_MS,
  WASM_TOOLS_ACCEPTED_RANGE,
  WASM_TOOLS_VERSION,
  WASM_RESOURCE_DEFAULTS,
  WASM_RESOURCE_MAXIMUMS,
  type WasmResourceLimits,
} from "../domain/wasm/wasmArtifact.js";
import { WASM_TOOLS_PROVIDER_IDENTITY } from "./WasmToolsRelease.js";
import {
  RETIRED_WABT_DIRECTORY_SETTING,
  WASM_TOOLS_PATH_SETTING,
} from "../process/wasmToolsCommand.js";
import { errorMessage } from "../kernel/errorMessage.js";
const OUTPUT_LIMIT_EXCERPT_BYTES = 4096;
const OPERATION = "inspect_wasm_artifact";

const WASM_BYTE_BUDGETS = {
  max_input_bytes: "inputBytes",
  max_output_bytes: "outputBytes",
  max_tool_bytes: "toolBytes",
} as const;
type WasmByteBudget = keyof typeof WASM_BYTE_BUDGETS;

const byteBudgetRecovery = (
  parameter: WasmByteBudget,
  value: number,
): string => {
  const maximum = WASM_RESOURCE_MAXIMUMS[WASM_BYTE_BUDGETS[parameter]];
  return `${parameter} is ${String(value)} bytes. ${value < maximum ? `Raise ${parameter} above ${String(value)} bytes (positive integer, maximum ${String(maximum)}), then retry the same complete input after cleanup settles.` : `This is already the runtime representation maximum of ${String(maximum)} bytes; use a suitable smaller complete input or report this blocker.`} The new value applies to the next inspection without restarting REA. command_timeout_ms, other byte budgets and client delivery settings do not raise this allowance. Do not truncate required bytes. Repeating the unchanged request fails the same way.`;
};

const byteBudgetLimit = (
  parameter: WasmByteBudget,
  value: number,
): { readonly limit?: AnalysisControlLimit } => {
  const key = WASM_BYTE_BUDGETS[parameter];
  const maximum = WASM_RESOURCE_MAXIMUMS[key];
  return value < maximum
    ? {
        limit: {
          control_kind: "parameter",
          parameter,
          effective_value: value,
          unit: "bytes",
          minimum: 1,
          maximum,
          default_value: WASM_RESOURCE_DEFAULTS[key],
          applies_at: "next_call",
        },
      }
    : {};
};

export type WasmToolsVersionProbe = {
  readonly configuration_key: typeof WASM_TOOLS_PATH_SETTING;
  readonly selected_by: "setting" | "PATH" | "well-known";
  readonly executable_path: string;
  readonly tool: "wasm-tools";
  readonly expected_version: typeof WASM_TOOLS_VERSION;
  readonly accepted_releases: string;
};

type WasmToolsFailureContext = {
  readonly commandTimeoutMs: number;
  readonly commandTimeoutSource?:
    | "default"
    | "setting"
    | "runtime"
    | "request"
    | undefined;
  readonly limits?: WasmResourceLimits;
  readonly versionProbe?: WasmToolsVersionProbe;
  readonly inputField?: readonly (string | number)[];
  readonly observedOutput?: AnalysisCapturedOutput | undefined;
};

export const wasmToolsConfigurationRecoveryAction = (
  cause?: unknown,
): string => {
  const code =
    cause instanceof Error && "code" in cause ? cause.code : undefined;
  const action =
    code === "EACCES" || code === "EPERM"
      ? "Check this REA process has read and execute access to the reported wasm-tools executable, or select an accessible trusted copy. "
      : code === "ENOTDIR" || code === "EISDIR"
        ? `Set ${WASM_TOOLS_PATH_SETTING} to the wasm-tools executable itself, not its directory. `
        : code === "ENOENT"
          ? "The reported wasm-tools executable is missing. "
          : code === "executable_not_found"
            ? "wasm-tools was not found on PATH or at the well-known locations. "
            : "";
  const about =
    code === undefined || code === "ENOENT" || code === "executable_not_found"
      ? `${EXTERNAL_TOOL_ABOUT["wasm-tools"]} ${ASK_BEFORE_INSTALLING} `
      : "";
  return `${about}${action}Install it with \`brew install wasm-tools\` (or \`cargo install --locked wasm-tools\`); REA finds wasm-tools on PATH, then at /opt/homebrew/bin/wasm-tools or /usr/local/bin/wasm-tools, with no setting. To use another copy, set absolute ${WASM_TOOLS_PATH_SETTING} to the executable. \`wasm-tools --version\` must report ${WASM_TOOLS_ACCEPTED_RANGE} on stdout with empty stderr; releases in that range other than ${WASM_TOOLS_VERSION} are admitted and reported as the observed banner. ${RETIRED_WABT_DIRECTORY_SETTING} is no longer used. Correct the reported executable, access or release before retrying, not the WASM input. A setting takes effect for the next CLI call, or after the MCP server is restarted with it in its launch environment or saved with rea config; a shell export does not update a running MCP server. Do not repeat the unchanged call or install tools without asking.`;
};
const wasmToolsUnavailable = (
  message: string,
  cause: unknown,
  details: AnalysisErrorOptions,
): AnalysisCapabilityUnavailableError =>
  new AnalysisCapabilityUnavailableError(
    WASM_TOOLS_PROVIDER_IDENTITY.id,
    OPERATION,
    message,
    {
      ...details,
      userMessage: `wasm-tools could not start. Check the executable, its access and that it reports wasm-tools ${WASM_TOOLS_ACCEPTED_RANGE}; inspect retained diagnostics.`,
      remediationAction: wasmToolsConfigurationRecoveryAction(cause),
    },
  );

const outputLimitExcerpt = (snapshot: ProviderProcessSnapshot) => ({
  ...capturedProviderOutput(snapshot),
  stdout: utf8HeadExcerpt(snapshot.stdout.text, OUTPUT_LIMIT_EXCERPT_BYTES)
    .text,
  stderr: utf8HeadExcerpt(snapshot.stderr.text, OUTPUT_LIMIT_EXCERPT_BYTES)
    .text,
  truncated: true,
});
const wasmToolsCommandTimeout = (
  execution: WasmToolsFailureContext | undefined,
) => {
  const timeoutMs =
    execution?.commandTimeoutMs ?? DEFAULT_WASM_COMMAND_TIMEOUT_MS;
  const timeoutSource =
    execution?.commandTimeoutMs === undefined
      ? "default"
      : execution.commandTimeoutSource;
  return {
    ms: timeoutMs,
    limit: analysisSettingLimit(
      "wasm.command_timeout_ms",
      timeoutMs,
      timeoutSource,
    ),
    userMessage: `A wasm-tools command reached its ${String(timeoutMs)} ms server/provider deadline (command_timeout_ms), not the whole-inspection or MCP client deadline.`,
    remediationAction: `${
      timeoutMs < MAX_NODE_TIMER_DELAY_MS
        ? `Increase command_timeout_ms above ${String(timeoutMs)} (integer milliseconds, maximum ${String(MAX_NODE_TIMER_DELAY_MS)}).`
        : `command_timeout_ms is already at the maximum supported ${String(MAX_NODE_TIMER_DELAY_MS)} ms; no higher command deadline is supported. Report this blocker or select another suitable complete artifact with caller approval.`
    } This is a per-call setting; no server restart is needed. Allow the MCP client deadline to cover all version/analysis commands, file checks, cleanup and delivery; increasing only that client deadline does not change this budget. max_input_bytes, max_tool_bytes and max_output_bytes are independent per-call controls; detail: summary reduces delivery size, not analysis work. Resolve any incomplete cleanup before retrying; do not repeat the unchanged failed call.`,
  };
};
const allocationRefused = (cause: unknown): boolean => {
  const physical = artifactFilePrimaryFacts(cause).cause;
  return (
    physical instanceof Error &&
    (("code" in physical &&
      [
        "ENOMEM",
        "ERR_MEMORY_ALLOCATION_FAILED",
        "ERR_BUFFER_TOO_LARGE",
      ].includes(String(physical.code))) ||
      (hostRangeErrorKind(physical) === "host-capacity" &&
        physical.message === "Array buffer allocation failed"))
  );
};

export const wasmToolsFailureDialect = (
  phase: "configuration" | "artifact" | "producer",
  path: string,
  execution?: WasmToolsFailureContext,
): ProviderFailureDialect => {
  const versionProbe = execution?.versionProbe;
  const limits = execution?.limits ?? WASM_RESOURCE_DEFAULTS;
  const outputLimitReason = `wasm-tools output exceeded the ${String(limits.outputBytes)}-byte output budget`;
  const observed =
    execution?.observedOutput === undefined
      ? {}
      : { capturedOutput: execution.observedOutput };
  const capturedOutput =
    (kind: ProviderOutcome["kind"]) => (snapshot: ProviderProcessSnapshot) =>
      kind === "output-limit"
        ? outputLimitExcerpt(snapshot)
        : capturedProviderOutput(snapshot);
  return {
    providerId: WASM_TOOLS_PROVIDER_IDENTITY.id,
    operation: OPERATION,
    observedOutput: execution?.observedOutput,
    recognise: (unknownCause, details) => {
      if (allocationRefused(unknownCause))
        return new AnalysisResourceConstraintError(
          OPERATION,
          "memory",
          "The host could not allocate the admitted WASM acquisition buffer",
          {
            max_input_bytes: limits.inputBytes,
            max_tool_bytes: limits.toolBytes,
          },
          {
            ...(() => {
              const { limit: _ignored, ...rest } = details;
              return rest;
            })(),
            cause: unknownCause,
            ...observed,
            retryable: false,
            remediationAction:
              "Byte admission does not reserve host memory. Free host memory or select a suitable process with sufficient capacity, then retry after cleanup settles. Increasing byte budgets or command_timeout_ms does not repair this allocation failure; do not replace a correctly working wasm-tools for this reason.",
          },
        );
      if (unknownCause instanceof RuntimeControlUnavailableError)
        return runtimeControlCapabilityError(
          WASM_TOOLS_PROVIDER_IDENTITY.id,
          OPERATION,
          unknownCause,
        );
      if (
        phase === "configuration" &&
        unknownCause instanceof ArtifactReaderFailure &&
        unknownCause.reason === "limit" &&
        unknownCause.boundary === "file-size"
      )
        return new AnalysisCapabilityUnavailableError(
          WASM_TOOLS_PROVIDER_IDENTITY.id,
          OPERATION,
          unknownCause.message,
          {
            ...details,
            cause: unknownCause,
            ...observed,
            userMessage: `The selected wasm-tools executable exceeds the ${String(limits.toolBytes)}-byte tool allowance (max_tool_bytes).`,
            remediationAction: byteBudgetRecovery(
              "max_tool_bytes",
              limits.toolBytes,
            ),
            ...byteBudgetLimit("max_tool_bytes", limits.toolBytes),
          },
        );
      return undefined;
    },
    command: (outcome) => ({
      operation: OPERATION,
      capturedOutput: capturedOutput(outcome.kind),
      details: versionProbe === undefined ? {} : { diagnostics: versionProbe },
      timeout: wasmToolsCommandTimeout(execution),
      outputLimit: {
        reason: outputLimitReason,
        limits: { max_output_bytes: limits.outputBytes },
        ...byteBudgetLimit("max_output_bytes", limits.outputBytes),
        recovery: {
          retryable: false,
          remediationAction: byteBudgetRecovery(
            "max_output_bytes",
            limits.outputBytes,
          ),
        },
      },
      launchUnavailable: (_failure, details) =>
        wasmToolsUnavailable(outcome.message, outcome.cause, details),
      dialect: (exit, details, unclassified) =>
        phase === "configuration"
          ? wasmToolsUnavailable(exit.message, exit.cause, details)
          : unclassified(),
    }),
    ...(phase === "artifact"
      ? {
          file: {
            path,
            description: "WebAssembly input",
            field: execution?.inputField ?? ["path"],
            fileSize: (limit, { limit: _ignored, ...details }) => {
              const inputLimit = byteBudgetLimit(
                "max_input_bytes",
                limits.inputBytes,
              ).limit;
              return new AnalysisResourceConstraintError(
                OPERATION,
                "file-size",
                limit.message,
                { maximum_input_bytes: limits.inputBytes },
                {
                  ...details,
                  retryable: false,
                  ...(inputLimit !== undefined
                    ? { limit: inputLimit }
                    : {
                        remediationAction: byteBudgetRecovery(
                          "max_input_bytes",
                          limits.inputBytes,
                        ),
                      }),
                },
              );
            },
          },
        }
      : {}),
    unclassified: (unrecognised, details) => {
      const reason = errorMessage(unrecognised);
      if (phase === "configuration") {
        const admission =
          unrecognised instanceof WasmAdmissionError ? unrecognised : undefined;
        return new AnalysisCapabilityUnavailableError(
          WASM_TOOLS_PROVIDER_IDENTITY.id,
          OPERATION,
          admission?.code ?? reason,
          {
            ...details,
            cause: unrecognised,
            ...observed,
            ...(admission === undefined
              ? {}
              : {
                  diagnostics: {
                    code: admission.code,
                    ...admission.detail,
                  },
                }),
            userMessage:
              admission === undefined
                ? reason
                : admission.code === "executable_not_found"
                  ? `wasm-tools was not found. Install it with brew install wasm-tools, or set ${WASM_TOOLS_PATH_SETTING} to its executable.`
                  : admission.code === "path_not_absolute"
                    ? `${WASM_TOOLS_PATH_SETTING} must be an absolute path to the wasm-tools executable.`
                    : "wasm-tools configuration cannot be used",
            remediationAction:
              wasmToolsConfigurationRecoveryAction(unrecognised),
          },
        );
      }
      if (phase === "artifact")
        return new AnalysisInputError(
          OPERATION,
          { ...details, cause: unrecognised },
          [
            {
              path: [...(execution?.inputField ?? ["path"])],
              reason: "invalid_value",
              message: reason,
            },
          ],
        );
      return new AnalysisOutputError(OPERATION, reason, {
        ...details,
        cause: unrecognised,
        ...observed,
      });
    },
  };
};
