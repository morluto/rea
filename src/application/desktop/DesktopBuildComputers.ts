import { HOST_PLATFORM } from "../../platform/HostPlatform.js";
import { randomUUID } from "node:crypto";

import {
  extraPackagesOf,
  type BuildSource,
} from "../../domain/desktop/appBuild.js";
import { counted } from "../../domain/desktop/appExportUnowned.js";
import { SETTLE_TIMING } from "../../domain/desktop/appSettle.js";
import {
  driverCall,
  type ComputerAction,
  type ComputerActionInput,
  type ScreenshotOptions,
} from "../../domain/desktop/computerActions.js";
import {
  AnalysisError,
  type AnalysisCapturedOutput,
} from "../../domain/analysisErrorBase.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import { ProviderAdapterError } from "../../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../../domain/providerCleanupError.js";
import { AnalysisCleanupRelease } from "../../domain/analysisCleanupRelease.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  AgentEnvComputer,
  COMPUTER_START_TIMING,
  AppDataRefusal,
  ComputerStartFailure,
  computerFailedOnReadiness,
  type ComputerStartTiming,
  type DriverResult,
} from "../../desktop/AgentEnvComputer.js";
import { ComputerHelper } from "../../desktop/AgentEnvComputerHelper.js";
import { AGENTENV_PROVIDER } from "../../desktop/AgentEnvProviderIdentity.js";
import type { ComputerRelease } from "../../domain/desktop/computerRelease.js";
import {
  resolveBuildComputerEnvironment,
  type BuildComputerDefaults,
} from "../../desktop/BuildComputerEnvironment.js";
import { buildSecretsDirectory } from "../../desktop/BuildSecretFiles.js";
import type { PrivateRuntimeRoot } from "../../process/PrivateRuntimeRoot.js";
import type { HostFileReader } from "../../ports/HostFileReader.js";
import type { ProgressReporter } from "../../ports/ProgressReporter.js";
import {
  BuildComputerActionLog,
  type ReadonlyActionLog,
} from "./DesktopBuildActionLog.js";
import { seededLockFiles, writeRequestBundle } from "./DesktopBuildBundle.js";
import { DesktopBuildCapture } from "./DesktopBuildCapture.js";
import { DesktopBuildOwnedWork } from "./DesktopBuildOwnedWork.js";
import {
  measureInFreshComputers,
  type MeasuredTask,
  type MeasureRequest,
} from "./DesktopBuildSolves.js";
import {
  DesktopBuildSecrets,
  settingsEnvironment,
  typeSecret,
} from "./DesktopBuildSecrets.js";
import type { BuildSettle } from "./DesktopBuildSettle.js";
import { DesktopBuildTurns } from "./DesktopBuildTurns.js";
import { DesktopBuildWitness } from "./DesktopBuildWitness.js";
import { ScreenJudgeProcess } from "../../desktop/ScreenJudgeProcess.js";
import { errorMessage } from "../../kernel/errorMessage.js";

const START = "start_build_computer";
const ACT = "act_on_build_computer";
const CLOSE = "close_build_computer";
const MEASURE = "measure_build_task";

export interface ForwardedResult<Value> {
  readonly value: Value;
  readonly content: DriverResult["content"];
}

type Acted = ForwardedResult<{
  readonly computer_id: string;
  readonly action: ComputerAction;
  readonly action_index: number;
  readonly result: Readonly<Record<string, JsonValue>> | null;
}>;

export interface BuildComputerSession {
  readonly sandboxId: string;
  readonly actions: ReadonlyActionLog;
  readonly startRecording: AgentEnvComputer["startRecording"];
  readonly endRecording: AgentEnvComputer["endRecording"];
  readonly recordingSegments: AgentEnvComputer["recordingSegments"];
}

interface HeldComputer {
  readonly computer: AgentEnvComputer | undefined;
  readonly release: (() => Promise<ComputerRelease>) | undefined;
  readonly workspace: PrivateRuntimeRoot | undefined;
  readonly actions: BuildComputerActionLog;
  readonly steps: BuildComputerSteps | undefined;
  readonly turns: DesktopBuildTurns;
  readonly cleanup: {
    resources: readonly string[];
    readonly release: AnalysisCleanupRelease;
  };
  closing: boolean;
}

const bindCleanupFailure = (held: HeldComputer, error: AnalysisError): void => {
  error.bindCleanupResourceOwner({
    get cleanupResources() {
      return held.cleanup.resources;
    },
  });
  held.cleanup.release.bind(error);
};

export interface BuildComputerSteps {
  readonly computer: AgentEnvComputer;
  readonly capture: DesktopBuildCapture;
  readonly witness: DesktopBuildWitness;
  readonly turns: DesktopBuildTurns;
}

export const unknownComputer = (operation: string): AnalysisInputError =>
  new AnalysisInputError(operation, {
    userMessage: "No build computer has this id in this REA server.",
    remediationAction: "Start one with start_build_computer.",
    conformsToInputContract: true,
  });

const failure = (
  operation: string,
  cause: unknown,
  signal: AbortSignal,
): AnalysisError => {
  if (cause instanceof AnalysisError) return cause;
  if (signal.aborted) return cancelledBy(operation, signal);
  return new ProviderAdapterError(AGENTENV_PROVIDER, operation, {
    userMessage: errorMessage(cause),
    cause,
  });
};

const driverMessage = (content: DriverResult["content"]): string =>
  content
    .flatMap((block) => (typeof block.text === "string" ? [block.text] : []))
    .join(" ");

type ResetCall =
  | { readonly kind: "unfinished"; readonly cause: unknown }
  | { readonly kind: "interrupted"; readonly cause: unknown }
  | { readonly kind: "done"; readonly result: DriverResult };

const reset = async (
  computer: AgentEnvComputer,
  fields: Readonly<Record<string, JsonValue>>,
  signal: AbortSignal,
): Promise<ResetCall> => {
  const startedAt = Date.now();
  try {
    await computer.appData("data/reset", signal);
  } catch (cause: unknown) {
    return { kind: "unfinished", cause };
  }
  try {
    await computer.waitUntilReady(signal);
    const ready = { reset: true, ready_ms: Date.now() - startedAt };
    if (fields.screenshot !== true)
      return {
        kind: "done",
        result: { isError: false, content: [], structured: ready },
      };
    const shot = await computer
      .callTool("computer_screenshot", {}, signal)
      .catch((cause: unknown) => {
        if (signal.aborted) throw cause;
        return errorMessage(cause);
      });
    if (typeof shot === "string" || shot.isError)
      return {
        kind: "done",
        result: {
          isError: false,
          content: [],
          structured: {
            ...ready,
            screenshot_error:
              typeof shot === "string" ? shot : driverMessage(shot.content),
          },
        },
      };
    return {
      kind: "done",
      result: {
        isError: false,
        content: shot.content,
        structured: { ...ready, frame: shot.structured },
      },
    };
  } catch (cause: unknown) {
    return { kind: "interrupted", cause };
  }
};

interface SharedSettings {
  readonly settle: BuildSettle;
  readonly secrets: DesktopBuildSecrets;
  readonly readHostFile: HostFileReader;
}

const liveComputer = (
  computer: AgentEnvComputer,
  workspace: PrivateRuntimeRoot | undefined,
  source: BuildSource,
  { settle, secrets, readHostFile }: SharedSettings,
  judge: ScreenJudgeProcess,
): HeldComputer => {
  const actions = new BuildComputerActionLog(secrets.redact);
  const turns = new DesktopBuildTurns();
  const capture = new DesktopBuildCapture(
    computer,
    source.kind === "request" ? source : undefined,
    {
      all: (signal) => secrets.all(signal),
      keep: (handle, bytes, signal) => secrets.keep(handle, bytes, signal),
      redact: secrets.redact,
      get hasDeclaredSecret() {
        return secrets.hasDeclaredSecret;
      },
    },
  );
  const witness = new DesktopBuildWitness(computer, actions, settle, {
    bundle:
      source.kind === "bundle"
        ? { path: source.path, judge: judge.judge }
        : undefined,
    redact: secrets.redactJson,
    readHostFile,
  });
  let closedComputer: Extract<ComputerRelease, { verified: true }> | undefined;
  const attempt = async (
    release: () => Promise<ComputerRelease>,
  ): Promise<ComputerRelease> => {
    try {
      return await release();
    } catch (cause: unknown) {
      return {
        verified: false,
        reason: errorMessage(cause),
        resources: [],
      };
    }
  };
  return {
    computer,
    release: async () => {
      const [commands, readers, judgeResult] = await Promise.all([
        attempt(() => capture.longRuns.release()),
        attempt(() => witness.readers.release()),
        attempt(() => judge.close()),
      ]);
      if (!readers.verified && witness.readers.hasRetryablePending()) {
        const failed = [commands, readers, judgeResult].filter(
          (result) => !result.verified,
        );
        return {
          verified: false,
          reason: failed.map((result) => result.reason).join("; "),
          resources: [...new Set(failed.flatMap((result) => result.resources))],
        };
      }
      const computerResult =
        closedComputer === undefined
          ? await attempt(() => computer.close())
          : closedComputer;
      if (computerResult.verified) {
        closedComputer = computerResult;
        if (!commands.verified)
          capture.longRuns.resolveAfterVerifiedComputerTeardown();
        if (!readers.verified)
          witness.readers.resolveAfterVerifiedComputerTeardown();
      }
      const failed = [
        judgeResult,
        computerResult,
        ...(!computerResult.verified && !commands.verified ? [commands] : []),
        ...(!computerResult.verified && !readers.verified ? [readers] : []),
      ].filter((result) => !result.verified);
      if (failed.length === 0 && computerResult.verified) return computerResult;
      return {
        verified: false,
        reason: failed.map((result) => result.reason).join("; "),
        resources: [...new Set(failed.flatMap((result) => result.resources))],
      };
    },
    workspace,
    actions,
    steps: {
      computer,
      capture,
      witness,
      turns,
    },
    turns,
    cleanup: { resources: [], release: new AnalysisCleanupRelease() },
    closing: false,
  };
};

const seededLockStartNotice = (locks: readonly string[]): string =>
  `The bundle's seed holds lock files, which can keep the app from starting when it finds its profile or document in use: ${counted(locks)}. Delete them from the bundle, or export it again, which leaves them out, and start again.`;

const withSeededLocks = async (
  source: BuildSource,
  cause: unknown,
): Promise<unknown> => {
  if (source.kind !== "bundle" || !computerFailedOnReadiness(cause))
    return cause;
  const { locks, unreadable } = await seededLockFiles(source.path);
  const notices = [
    ...(locks.length === 0 ? [] : [seededLockStartNotice(locks)]),
    ...(unreadable.length === 0
      ? []
      : [
          `REA could not check these seed folders for lock files: ${unreadable.map(({ path, reason }) => `${path}: ${reason}`).join("; ")}. Other lock files remain unknown.`,
        ]),
  ];
  return notices.length === 0
    ? cause
    : new ComputerStartFailure(
        `${cause.message} ${notices.join(" ")}`,
        cause.remediation,
        { cause, reason: cause.reason },
      );
};

const startFailure = (
  cause: unknown,
  signal: AbortSignal,
  output: AnalysisCapturedOutput | undefined,
  kept: { readonly id: string; readonly release: ComputerRelease },
): AnalysisError => {
  if (cause instanceof AnalysisError && kept.release.verified) return cause;
  const options = {
    ...(output === undefined ? {} : { capturedOutput: output }),
    ...(kept.release.verified
      ? {}
      : {
          cleanup: {
            reason: kept.release.reason,
            resources: kept.release.resources,
          },
          diagnostics: { computer_id: kept.id },
          remediationAction: `REA keeps this computer's teardown as ${kept.id}; once the reported problem is fixed, call close_build_computer with that computer_id.`,
        }),
  };
  if (signal.aborted) return cancelledBy(START, signal, options);
  return new ProviderAdapterError(AGENTENV_PROVIDER, START, {
    ...(cause instanceof ComputerStartFailure &&
    cause.remediation !== undefined &&
    kept.release.verified
      ? { remediationAction: cause.remediation }
      : {}),
    userMessage: errorMessage(cause),
    ...options,
    cause,
  });
};

export class DesktopBuildComputers {
  readonly #computers = new Map<string, HeldComputer>();
  readonly #work = new DesktopBuildOwnedWork();
  readonly #secrets: DesktopBuildSecrets;
  readonly #shared: SharedSettings;

  constructor(
    private readonly environment: Readonly<NodeJS.ProcessEnv>,
    private readonly readHostFile: HostFileReader,
    settle: BuildSettle = SETTLE_TIMING,
    private readonly defaults: BuildComputerDefaults = {},
    private readonly startTiming: ComputerStartTiming = COMPUTER_START_TIMING,
  ) {
    this.#secrets = new DesktopBuildSecrets(
      buildSecretsDirectory(environment, HOST_PLATFORM.platform),
    );
    this.#shared = { settle, secrets: this.#secrets, readHostFile };
  }

  get progressMs(): number {
    return this.startTiming.progressMs;
  }

  get redaction(): Pick<DesktopBuildSecrets, "redact" | "redactJson"> {
    return this.#secrets;
  }

  async start(
    input: {
      readonly source: BuildSource;
      readonly screenshot?: ScreenshotOptions | undefined;
    },
    signal: AbortSignal,
    progress?: ProgressReporter,
  ): Promise<
    Result<
      ForwardedResult<{
        readonly computer_id: string;
        readonly sandbox_id: string;
        readonly environment: string;
        readonly extra_packages: string[];
        readonly screenshot: Readonly<Record<string, JsonValue>> | null;
      }>,
      AnalysisError
    >
  > {
    return this.#work.run(START, signal, (stopping) =>
      this.#start(input, stopping, progress),
    );
  }

  measure(
    input: MeasureRequest,
    signal: AbortSignal,
    progress?: ProgressReporter,
  ): Promise<Result<MeasuredTask, AnalysisError>> {
    return this.#work.run(MEASURE, signal, (stopping) =>
      measureInFreshComputers(
        input,
        {
          environment: this.environment,
          defaults: this.defaults,
          retainCleanup: (owner) => this.#work.retain(owner),
          resources: this.#work.resources,
          readHostFile: this.readHostFile,
        },
        stopping,
        progress,
      ),
    );
  }

  async #start(
    input: Parameters<DesktopBuildComputers["start"]>[0],
    signal: AbortSignal,
    progress: ProgressReporter | undefined,
  ): ReturnType<DesktopBuildComputers["start"]> {
    const { source } = input;
    const resolved = await this.#environment(source, signal);
    if (!resolved.ok) return resolved;
    const environment = resolved.value;
    let target: {
      readonly bundle: string;
      readonly name: string;
      readonly workspace?: PrivateRuntimeRoot;
    };
    try {
      target =
        source.kind === "bundle"
          ? { bundle: source.path, name: source.path }
          : await writeRequestBundle(source, environment, this.#work.resources);
    } catch (cause: unknown) {
      return err(failure(START, cause, signal));
    }
    const id = randomUUID();
    let helper: ComputerHelper | undefined;
    let computer: AgentEnvComputer | undefined;
    try {
      helper = await ComputerHelper.spawn({
        bundle: target.bundle,
        environment,
        signal,
        operation: START,
      });
      const connected = await AgentEnvComputer.connect(
        helper,
        signal,
        progress === undefined
          ? undefined
          : (message) => {
              void progress
                .report({ phase: START, completed: 0, total: null, message })
                .catch(() => undefined);
            },
        this.startTiming,
      );
      computer = connected.computer;
      const shot = driverCall("screenshot", input.screenshot ?? {});
      if (!shot.ok) throw new TypeError("screenshot options are its own");
      const taken =
        Object.keys(shot.value.arguments).length === 0
          ? connected.frame
          : await computer.callTool(
              shot.value.tool,
              shot.value.arguments,
              signal,
            );
      this.#computers.set(
        id,
        liveComputer(
          computer,
          target.workspace,
          source,
          this.#shared,
          new ScreenJudgeProcess(environment),
        ),
      );
      return ok({
        value: {
          computer_id: id,
          sandbox_id: computer.sandboxId,
          environment: target.name,
          extra_packages: [...extraPackagesOf(source)],
          screenshot: taken.isError ? null : taken.structured,
        },
        content: taken.content,
      });
    } catch (cause: unknown) {
      const owner = helper;
      const connected = computer;
      this.#computers.set(id, {
        computer: undefined,
        release:
          connected !== undefined
            ? () => connected.close()
            : owner === undefined
              ? undefined
              : () => owner.release(),
        workspace: target.workspace,
        actions: new BuildComputerActionLog(this.#secrets.redact),
        steps: undefined,
        turns: new DesktopBuildTurns(),
        cleanup: { resources: [], release: new AnalysisCleanupRelease() },
        closing: true,
      });
      const release = await this.#retire(id);
      const failed = signal.aborted
        ? cause
        : await withSeededLocks(source, cause);
      const error = startFailure(failed, signal, owner?.output(), {
        id,
        release,
      });
      const retained = this.#computers.get(id);
      if (!release.verified && retained !== undefined) {
        retained.cleanup.resources = release.resources;
        bindCleanupFailure(retained, error);
      }
      return err(error);
    }
  }

  async act(
    input: ComputerActionInput,
    signal: AbortSignal,
  ): Promise<Result<Acted, AnalysisError>> {
    const { computer_id: id, action, ...fields } = input;
    const held = this.#computers.get(id);
    const computer = held?.computer;
    if (held === undefined || computer === undefined || held.closing)
      return err(unknownComputer(ACT));
    const call = driverCall(action, fields);
    if (!call.ok)
      return err(
        new AnalysisInputError(
          ACT,
          {
            userMessage:
              call.error.missing === true
                ? `${action} needs ${call.error.field}.`
                : `${action} does not take ${call.error.field}; it takes ${call.error.accepted.join(", ")}.`,
          },
          [
            {
              path: [call.error.field],
              reason:
                call.error.missing === true
                  ? "missing_argument"
                  : "unknown_argument",
              expected: [...call.error.accepted],
            },
          ],
        ),
      );
    return held.turns.run(ACT, signal, (turn) =>
      this.#forward(held, computer, { id, action, ...call.value }, turn),
    );
  }

  async #forward(
    held: HeldComputer,
    computer: AgentEnvComputer,
    call: {
      readonly id: string;
      readonly action: ComputerAction;
      readonly tool: string;
      readonly arguments: Readonly<Record<string, JsonValue>>;
    },
    signal: AbortSignal,
  ): Promise<Result<Acted, AnalysisError>> {
    const { id, action } = call;
    const logged = held.actions.begin(action, call.tool, call.arguments);
    if (action === "type_secret") {
      const handle = String(call.arguments.secret);
      const typed = await typeSecret(this.#secrets, computer, handle, signal);
      logged.settle(typed.outcome);
      return typed.answer(id, logged.index);
    }
    let result: DriverResult;
    try {
      if (action === "reset") {
        const outcome = await reset(computer, call.arguments, signal);
        if (outcome.kind === "unfinished") {
          logged.settle("failed", {
            unsettled: !(outcome.cause instanceof AppDataRefusal),
          });
          return err(failure(ACT, outcome.cause, signal));
        }
        // The seed restore is already observed. A later cancel or readiness
        // failure must not make the witness treat that restore as absent.
        logged.settle("applied");
        if (outcome.kind === "interrupted")
          return err(failure(ACT, outcome.cause, signal));
        result = outcome.result;
      } else {
        result = await computer.callTool(call.tool, call.arguments, signal);
      }
    } catch (cause: unknown) {
      logged.settle("failed");
      return err(failure(ACT, cause, signal));
    }
    logged.settle(result.isError ? "refused" : "applied");
    if (result.isError)
      return err(
        new AnalysisInputError(ACT, {
          userMessage: `The computer refused the ${action}: ${driverMessage(result.content)}`,
          remediationAction:
            "Follow the computer's message; actions on frame coordinates need a screenshot first.",
          conformsToInputContract: true,
        }),
      );
    return ok({
      value: {
        computer_id: id,
        action,
        action_index: logged.index,
        result: result.structured,
      },
      content: result.content,
    });
  }

  async #environment(
    source: BuildSource,
    signal?: AbortSignal,
  ): Promise<Result<Readonly<NodeJS.ProcessEnv>, AnalysisError>> {
    const settings = await settingsEnvironment(this.#secrets, source, signal);
    if (!settings.ok) return settings;
    const environment = await resolveBuildComputerEnvironment(
      this.environment,
      HOST_PLATFORM.platform,
      this.defaults,
    );
    return ok({ ...environment, ...settings.value });
  }

  async close(id: string): Promise<
    Result<
      {
        readonly computer_id: string;
        readonly teardown: "agentenv" | "container_label";
      },
      AnalysisError
    >
  > {
    const held = this.#computers.get(id);
    if (held === undefined) return err(unknownComputer(CLOSE));
    held.closing = true;
    const release = await held.turns.close(() => this.#retire(id));
    held.cleanup.resources = release.verified ? [] : release.resources;
    if (release.verified) {
      held.cleanup.release.confirm();
      return ok({ computer_id: id, teardown: release.teardown });
    }
    const failure = new ProviderCleanupError(
      AGENTENV_PROVIDER,
      release.resources,
      { reason: release.reason },
      { operation: CLOSE, remediationAction: release.reason },
    );
    bindCleanupFailure(held, failure);
    return err(failure);
  }

  async #retire(id: string): Promise<ComputerRelease> {
    const held = this.#computers.get(id);
    if (held === undefined) return { verified: true, teardown: "agentenv" };
    held.closing = true;
    const release = (await held.release?.()) ?? {
      verified: true,
      teardown: "agentenv",
    };
    if (!release.verified) return release;
    try {
      await held.workspace?.close();
    } catch (cause: unknown) {
      return {
        verified: false,
        reason: `the build bundle folder could not be removed: ${errorMessage(cause)}`,
        resources: [held.workspace?.path ?? id],
      };
    }
    this.#computers.delete(id);
    return release;
  }

  async closeAll(): Promise<void> {
    const failures = await this.#work.close();
    for (const result of await Promise.all(
      [...this.#computers.keys()].map((id) => this.close(id)),
    ))
      if (!result.ok) failures.push(result.error);
    try {
      await this.#secrets.close();
    } catch (cause: unknown) {
      failures.push(
        cause instanceof AnalysisError
          ? cause
          : new ProviderAdapterError(AGENTENV_PROVIDER, "close_build_secrets", {
              cause,
              userMessage: "Could not close build secret files.",
            }),
      );
    }
    if (failures.length > 0)
      throw new AggregateError(
        failures,
        "Build computer teardown is incomplete",
      );
  }

  steps(id: string): BuildComputerSteps | undefined {
    const held = this.#computers.get(id);
    return held === undefined || held.closing ? undefined : held.steps;
  }

  session(id: string): BuildComputerSession | undefined {
    const held = this.#computers.get(id);
    const computer = held?.computer;
    if (held === undefined || computer === undefined) return undefined;
    return {
      sandboxId: computer.sandboxId,
      actions: held.actions,
      startRecording: (...request) => computer.startRecording(...request),
      endRecording: (...request) => computer.endRecording(...request),
      recordingSegments: (...request) => computer.recordingSegments(...request),
    };
  }
}
