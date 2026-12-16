import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { cancelledBy } from "../../domain/analysisErrorCore.js";
import {
  desktopApplicationCaptureSchema,
  desktopCaptureProgressSchema,
  type DesktopApplicationCapture,
} from "../../domain/desktop/desktopCapture.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { AGENTENV_PROVIDER } from "../../desktop/AgentEnvProviderIdentity.js";
import type {
  BuildControllerAnswer,
  ControlledComputer,
} from "../../ports/BuildComputerControl.js";
import {
  adapterError,
  readOutput,
  reportedFailure,
} from "./DesktopBuildCommands.js";

const STDERR_QUOTE = { lines: 8, characters: 800 } as const;
const LINE_QUOTE = 300;

const ending = (text: string, limit: number): string => {
  const characters = [...text.trim()];
  return characters.length <= limit
    ? characters.join("")
    : `…${characters.slice(-limit).join("")}`;
};

const stderrEnding = (stderr: string): string => {
  const text = stderr.trim();
  let end = text.length;
  const kept: string[] = [];
  let size = 0;
  while (end > 0) {
    const start = text.lastIndexOf("\n", end - 1) + 1;
    const line = text.slice(start, end);
    const grown = size + line.length + 1;
    if (
      kept.length === STDERR_QUOTE.lines ||
      (kept.length > 0 && grown > STDERR_QUOTE.characters)
    )
      break;
    kept.unshift(line);
    end = start - 1;
    size = grown;
  }
  const quoted = ending(kept.join("\n"), STDERR_QUOTE.characters);
  return end > 0 ? `…\n${quoted}` : quoted;
};

const lastProgress = (progress: string | undefined): string | undefined => {
  const lines = (progress ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const parsed = desktopCaptureProgressSchema.safeParse(
        JSON.parse(lines[index] ?? ""),
      );
      if (parsed.success) return parsed.data.rea_progress.message;
    } catch {
      // A line cut by the tail, or one the capture's runtime wrote.
    }
  }
  return lines.at(-1);
};

type Redact = (text: string) => string;
const unredacted: Redact = (text) => text;

export const notAnswered = (
  operation: string,
  answer: BuildControllerAnswer,
  redact: Redact = unredacted,
): AnalysisError => {
  if (answer.error !== undefined) return adapterError(operation, answer.error);
  const last = lastProgress(answer.progress);
  const progress =
    last === undefined
      ? ""
      : ` Its last progress: ${ending(redact(last), LINE_QUOTE)}`;
  return adapterError(
    operation,
    answer.exited === undefined
      ? `The capture did not answer in time.${progress}`
      : `The capture ended with exit status ${String(answer.exited)} before it answered.${progress}`,
  );
};

export interface CaptureStep {
  readonly operation: string;
  readonly when: string;
  readonly afterAppExit: string;
}

const appExited = (
  step: CaptureStep,
  recorded: DesktopApplicationCapture,
  exitStatus: number,
  redact: Redact,
): AnalysisError | undefined => {
  const { application, session } = recorded;
  if (session.end_reason !== "application_exited") return undefined;
  const { exit } = session;
  const ended =
    exit === null
      ? "ended"
      : exit.signal === null
        ? `exited with code ${String(exit.code)}`
        : `was ended by ${exit.signal}`;
  const window =
    session.first_window_ms === null ? " without opening a window" : "";
  const stderr =
    session.stderr.trim() === ""
      ? "it wrote nothing to stderr"
      : `its stderr ends: ${stderrEnding(redact(session.stderr))}`;
  return new ProviderAdapterError(AGENTENV_PROVIDER, step.operation, {
    userMessage: `${ending(redact(application.argv[0] ?? "The app"), LINE_QUOTE)} ${ended} after ${String(session.duration_ms)} ms${window}; ${stderr}`,
    remediationAction: step.afterAppExit,
    diagnostics: {
      capture_exit_status: exitStatus,
      application: { argv: [...application.argv] },
      session: {
        end_reason: session.end_reason,
        duration_ms: session.duration_ms,
        exit: session.exit,
        first_window_ms: session.first_window_ms,
        stderr: session.stderr,
        stderr_truncated: session.stderr_truncated,
      },
      limitations: [...recorded.limitations],
    },
  });
};

export const endedCapture = async (
  computer: ControlledComputer,
  step: CaptureStep & { readonly folder: string; readonly redact?: Redact },
  answer: BuildControllerAnswer,
  signal: AbortSignal,
): Promise<AnalysisError> => {
  const { redact = unredacted } = step;
  if (answer.exited === undefined || answer.output_bytes === undefined)
    return notAnswered(step.operation, answer, redact);
  try {
    const output = await readOutput(
      computer,
      `${step.folder}/capture.out`,
      answer.output_bytes,
      signal,
    );
    if (output.kind === "failure")
      return reportedFailure(
        step.operation,
        output,
        `The capture failed ${step.when}: `,
      );
    const recorded = desktopApplicationCaptureSchema.safeParse(output.result);
    return (
      (recorded.success
        ? appExited(step, recorded.data, answer.exited, redact)
        : undefined) ?? notAnswered(step.operation, answer, redact)
    );
  } catch (cause: unknown) {
    if (cause instanceof AnalysisError) return cause;
    if (signal.aborted) return cancelledBy(step.operation, signal);
    return notAnswered(step.operation, answer, redact);
  }
};
