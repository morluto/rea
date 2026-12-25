import type {
  Radare2FunctionAnalysis,
  Radare2FunctionAnalysisCommandRecord,
  Radare2FunctionAnalysisPort,
  Radare2FunctionAnalysisRequest,
} from "../application/reverse/Radare2FunctionAnalysisPort.js";
import { err, ok, type Result } from "../domain/result.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import { AnalysisOutputError } from "../domain/analysisErrorCore.js";
import { analysisErrorWithCleanupDependencies } from "../domain/analysisErrorCleanup.js";
import { DEFAULT_REVERSE_COMMAND_TIMEOUT_MS } from "../domain/reverseEngineering.js";
import {
  Radare2SessionManager,
  type Radare2CommandResult,
} from "../radare2/Radare2SessionManager.js";
import type { OwnedPartialObservation } from "../domain/analysisErrorBase.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { RADARE2_PROVIDER_IDENTITY } from "../radare2/Radare2Command.js";
import { probeRadare2SessionVersion } from "../radare2/Radare2Doctor.js";

const OPERATION = "analyze_function_with_radare2";

const COMMANDS = {
  analysis: "aaa",
  disassembly: "pdfj",
  call_graph: "agcj",
  xrefs: "axtj",
  pseudo_code: "pdc",
} as const;

type ViewName =
  | "analysis"
  | "disassembly"
  | "call_graph"
  | "xrefs"
  | "pseudo_code";

interface ParsedView {
  readonly value: JsonValue;
  readonly parsed: boolean;
}

const parseJson = (text: string): ParsedView => {
  try {
    return {
      value: JSON.parse(
        text,
        (_key, value, context?: { readonly source?: string }) => {
          if (typeof value !== "number" || Number.isSafeInteger(value))
            return value;
          const source = context?.source ?? "";
          return /^-?[0-9]+$/u.test(source) ? source : value;
        },
      ) as JsonValue,
      parsed: true,
    };
  } catch {
    return { value: null, parsed: false };
  }
};

const commandErrorLogs = (result: Radare2CommandResult): readonly string[] =>
  result.command_logs
    .filter((log) => log.type.toUpperCase() === "ERROR")
    .map((log) => log.message);

const viewFailure = (
  name: ViewName,
  result: Radare2CommandResult,
): string | null => {
  const errors = commandErrorLogs(result);
  if (result.command_error || errors.length > 0)
    return `${name}: radare2 reported an error (${
      [...errors, ...(result.command_error ? [result.command] : [])].join(
        "; ",
      ) || result.command
    }).`;
  if (result.completion_status !== "complete")
    return `${name}: the reply did not complete (output or frame limit reached).`;
  return null;
};

const commandRecord = (
  view: keyof typeof COMMANDS,
  result: Radare2CommandResult,
): Radare2FunctionAnalysisCommandRecord => ({
  view,
  command: result.command,
  completed: result.completion_status === "complete",
  command_error: result.command_error,
  output: result.output,
  output_truncated: result.output_truncated,
  output_invalid_utf8: result.output_invalid_utf8 === true,
  logs: result.command_logs.map((log) => ({
    type: log.type,
    ...(log.origin === undefined ? {} : { origin: log.origin }),
    message: log.message,
  })),
});

const commandRecords = (
  results: Partial<Record<keyof typeof COMMANDS, Radare2CommandResult>>,
): readonly Radare2FunctionAnalysisCommandRecord[] =>
  (Object.keys(COMMANDS) as (keyof typeof COMMANDS)[]).flatMap((key) => {
    const result = results[key];
    return result === undefined ? [] : [commandRecord(key, result)];
  });

const partialAnalysis = (
  request: Radare2FunctionAnalysisRequest,
  results: Partial<Record<keyof typeof COMMANDS, Radare2CommandResult>>,
): Radare2FunctionAnalysis | undefined => {
  const missing = Object.keys(COMMANDS).filter(
    (key) => results[key as keyof typeof COMMANDS] === undefined,
  );
  if (missing.length === Object.keys(COMMANDS).length) return undefined;
  const disassembly = parseJson(results.disassembly?.output ?? "");
  const callGraph = parseJson(results.call_graph?.output ?? "");
  const xrefs = parseJson(results.xrefs?.output ?? "");
  return {
    provider: RADARE2_PROVIDER_IDENTITY,
    providerId: RADARE2_PROVIDER_IDENTITY.id,
    function: request.function,
    disassembly: disassembly.value,
    call_graph: callGraph.value,
    xrefs: xrefs.value,
    pseudo_code: results.pseudo_code?.output ?? "",
    command_records: commandRecords(results),
    limitations: [
      "The dossier stopped before every view completed; the collected views are retained and the missing ones are named.",
      ...missing.map((key) => `${key}: not collected.`),
    ],
  };
};

const gather = async (
  request: Radare2FunctionAnalysisRequest,
  manager: Radare2SessionManager,
): Promise<Result<Radare2FunctionAnalysis, AnalysisError>> => {
  const started = await manager.start({ path: request.path }, request.signal);
  if (!started.ok) return started;
  const sessionId = started.value.session_id;
  const results: Partial<Record<keyof typeof COMMANDS, Radare2CommandResult>> =
    {};
  const commandTimeoutMs =
    request.commandTimeoutMs ?? DEFAULT_REVERSE_COMMAND_TIMEOUT_MS;
  let stopped = false;
  for (const [key, command] of Object.entries(COMMANDS) as [
    keyof typeof COMMANDS,
    string,
  ][]) {
    const executed = await manager.execute(
      sessionId,
      key === "analysis" ? command : `${command} @ ${request.function}`,
      request.signal,
      { commandTimeoutMs, operation: OPERATION },
    );
    if (!executed.ok) {
      const partial = partialAnalysis(request, results);
      if (partial === undefined) return executed;
      return err(
        new AnalysisOutputError(OPERATION, errorMessage(executed.error), {
          cause: executed.error,
          partialObservation: {
            function_analysis: partial,
          } as unknown as OwnedPartialObservation,
        }),
      );
    }
    results[key] = executed.value.result;
    if (key === "analysis") {
      const setup = executed.value.result;
      const errors = commandErrorLogs(setup);
      if (
        setup.command_error ||
        errors.length > 0 ||
        setup.completion_status !== "complete"
      ) {
        const logs = setup.command_logs.map((log) => log.message).join("; ");
        const partial = partialAnalysis(request, results);
        const failure = new AnalysisOutputError(
          OPERATION,
          setup.command_error || errors.length > 0
            ? `analysis (aaa) failed: ${logs || "radare2 reported an error"}.`
            : "analysis (aaa) did not complete (output or frame limit reached); the dossier views would describe an unanalyzed database.",
          ...(partial === undefined
            ? []
            : [
                {
                  partialObservation: {
                    function_analysis: partial,
                  } as unknown as OwnedPartialObservation,
                },
              ]),
        );
        return err(failure);
      }
    }
    if (executed.value.result.completion_status !== "complete") {
      stopped = true;
      break;
    }
  }
  const disassembly = parseJson(results.disassembly?.output ?? "");
  const callGraph = parseJson(results.call_graph?.output ?? "");
  const xrefs = parseJson(results.xrefs?.output ?? "");
  const limitations = [
    ...(
      [
        ["analysis", "analysis"],
        ["disassembly", "disassembly"],
        ["call_graph", "call_graph"],
        ["xrefs", "xrefs"],
        ["pseudo_code", "pseudo_code"],
      ] as const
    ).flatMap(([name, key]) => {
      const result = results[key];
      return result === undefined
        ? []
        : [
            ...(result.output_invalid_utf8 === true
              ? [
                  `${name}: output was not valid UTF-8; text may contain replacement characters.`,
                ]
              : []),
            ...[viewFailure(name, result)].filter(
              (value): value is string => value !== null,
            ),
          ];
    }),
    ...(
      [
        ["disassembly", disassembly],
        ["call_graph", callGraph],
        ["xrefs", xrefs],
      ] as const
    ).flatMap(([name, view]) =>
      view.parsed || results[name as keyof typeof COMMANDS] === undefined
        ? []
        : [`${name}: the reply was not valid JSON.`],
    ),
    ...Object.keys(COMMANDS)
      .filter(
        (key) => stopped && results[key as keyof typeof COMMANDS] === undefined,
      )
      .map(
        (key) =>
          `${key}: not collected because the previous reply did not complete.`,
      ),
  ];
  return ok({
    provider: RADARE2_PROVIDER_IDENTITY,
    providerId: RADARE2_PROVIDER_IDENTITY.id,
    function: request.function,
    disassembly: disassembly.value,
    call_graph: callGraph.value,
    xrefs: xrefs.value,
    pseudo_code: results.pseudo_code?.output ?? "",
    command_records: commandRecords(results),
    limitations,
  });
};

export const createRadare2FunctionAnalysis = (
  environment: Readonly<NodeJS.ProcessEnv>,
): Radare2FunctionAnalysisPort => {
  const retained = new Set<Radare2SessionManager>();
  return {
    async analyze(
      request: Radare2FunctionAnalysisRequest,
    ): Promise<Result<Radare2FunctionAnalysis, AnalysisError>> {
      const manager = new Radare2SessionManager(environment, {
        versionCheck: (executable, signal) =>
          probeRadare2SessionVersion(
            environment,
            executable,
            signal,
            OPERATION,
          ),
      });
      let outcome: Result<Radare2FunctionAnalysis, AnalysisError>;
      try {
        outcome = await gather(request, manager);
      } catch (cause) {
        outcome = err(new AnalysisOutputError(OPERATION, errorMessage(cause)));
      }
      try {
        await manager.closeAll();
      } catch (cause) {
        retained.add(manager);
        const retainedFailure =
          cause instanceof AggregateError
            ? cause.errors.find(
                (error): error is AnalysisError =>
                  error instanceof AnalysisError,
              )
            : undefined;
        if (outcome.ok) {
          const cleanupFailure = new AnalysisOutputError(
            OPERATION,
            `The dossier session could not be stopped: ${errorMessage(cause)}`,
            {
              cleanupOnly: true,
              partialObservation: {
                function_analysis:
                  outcome.value as unknown as OwnedPartialObservation,
              },
              ...(retainedFailure === undefined
                ? {}
                : { cleanupPrimary: retainedFailure }),
            },
          );
          return err(cleanupFailure);
        }
        const cleanupFailure =
          retainedFailure ??
          new AnalysisOutputError(
            OPERATION,
            `The dossier session could not be stopped: ${errorMessage(cause)}`,
          );
        return err(
          analysisErrorWithCleanupDependencies(
            outcome.error,
            cleanupFailure,
            OPERATION,
          ),
        );
      }
      return outcome;
    },
    async retryCleanup(): Promise<Result<null, AnalysisError>> {
      let failure: AnalysisError | undefined;
      for (const manager of retained) {
        const retried = await manager.retryCleanupFailures();
        if (retried.ok) retained.delete(manager);
        else failure ??= retried.error;
      }
      return failure === undefined ? ok(null) : err(failure);
    },
    pendingCleanupOwners(): readonly object[] {
      return [...retained];
    },
  };
};
