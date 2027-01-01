import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
} from "../resources/index.js";
import {
  AnalysisError,
  type AnalysisCleanupObservation,
} from "../domain/analysisErrorBase.js";
import {
  withInheritedCleanupOwnership,
  withSecondaryCleanupFailure,
} from "../domain/analysisErrorCleanup.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { bindRegularFileCleanup } from "../process/RegularFileRead.js";

interface SetupCleanupTask {
  readonly rejectedPrefix?: string;
  close(): Promise<string | AnalysisCleanupObservation | AnalysisError | void>;
}

const setupCleanupReport = (
  cause: unknown,
  observation: AnalysisCleanupObservation,
): AnalysisError =>
  new ProviderCleanupError(
    "setup",
    observation.resources,
    { reason: observation.reason },
    { cause, cleanup: observation, operation: "setup" },
  );

export const setupCleanupError = (
  cause: unknown,
  observation = ArtifactReaderFailure.cleanupObservation(cause, []),
): AnalysisError => {
  if (cause instanceof AnalysisError && cause.carriesCleanup) return cause;
  const error = setupCleanupReport(cause, observation);
  bindRegularFileCleanup(cause, error);
  return error;
};

export const setupCleanupReason = (error: AnalysisError): string =>
  error.cleanup?.reason ??
  (typeof error.diagnostics?.reason === "string"
    ? error.diagnostics.reason
    : error.message);

class SetupCleanupChild {
  #generation = {};
  #attempted: object | undefined;
  #completed: object | undefined;
  #failure: { readonly owner: AnalysisError; cause: AnalysisError } | undefined;
  #reportedErrors = new WeakSet<AnalysisError>();
  #delegated: AnalysisError | undefined;
  #reason = "";
  #resources: readonly string[] = [];
  #attempt: ReturnType<SetupCleanupTask["close"]> = Promise.resolve();
  #lease = this.#newLease();

  constructor(private readonly task: SetupCleanupTask) {}

  admit(): void {
    this.#generation = {};
  }
  get hasNewGeneration(): boolean {
    return this.#attempted !== this.#generation;
  }

  get failure():
    | {
        readonly owner: AnalysisError;
        readonly cause: AnalysisError;
        readonly reason: string;
      }
    | undefined {
    if (this.#failure !== undefined && !this.#failure.owner.cleanupIncomplete) {
      this.#completed = this.#attempted;
      this.#failure = undefined;
      this.#reportedErrors = new WeakSet();
    }
    return this.#failure === undefined
      ? undefined
      : { ...this.#failure, reason: this.#reason };
  }

  close(): Promise<void> {
    void this.failure;
    if (this.#completed === this.#generation) return Promise.resolve();
    if (this.#lease.released || this.#completed !== undefined) {
      this.#lease = this.#newLease();
      this.#completed = undefined;
      this.#delegated = undefined;
    }
    const generation = this.#generation;
    this.#attempted = generation;
    try {
      this.#attempt = this.task.close();
    } catch (cause: unknown) {
      this.#attempt = Promise.reject(cause);
    }
    return this.#lease.release().then(() => {
      this.#completed = generation;
    });
  }

  #newLease(): AnalysisCleanupLease {
    return new AnalysisCleanupLease(() => this.#execute(), this);
  }

  get cleanupResources(): readonly string[] {
    return this.#resources;
  }

  async #execute(): Promise<void> {
    let failure: AnalysisError;
    try {
      const report = await this.#attempt;
      if (report === undefined) return;
      failure =
        report instanceof AnalysisError
          ? setupCleanupError(report)
          : setupCleanupError(
              undefined,
              typeof report === "string"
                ? { reason: report, resources: [] }
                : report,
            );
      this.#reason = setupCleanupReason(failure);
    } catch (cause: unknown) {
      failure = setupCleanupError(cause);
      this.#reason =
        (this.task.rejectedPrefix === undefined
          ? ""
          : this.task.rejectedPrefix + ": ") + setupCleanupReason(failure);
    }
    if (this.#failure !== undefined) this.#failure.cause = failure;
    let dependency = failure;
    if (failure.cleanupIncomplete && !failure.hasCleanupOwner) {
      this.#resources = [...failure.cleanupResources];
      if (this.#delegated === undefined) {
        this.#delegated = setupCleanupReport(failure, {
          reason: this.#reason,
          resources: this.#resources,
        });
        new AnalysisCleanupLeaseGroup(this.#delegated, [this.#lease]);
      }
      dependency = this.#delegated;
    }
    if (dependency !== undefined && dependency.cleanupIncomplete) {
      if (!this.#reportedErrors.has(dependency)) {
        if (
          this.#failure === undefined ||
          !this.#failure.owner.cleanupIncomplete
        ) {
          this.#failure = {
            owner: withInheritedCleanupOwnership(
              setupCleanupReport(
                new AggregateError(
                  [dependency],
                  "Setup child cleanup authorities",
                ),
                { reason: this.#reason, resources: [] },
              ),
              dependency,
            ),
            cause: failure,
          };
          this.#reportedErrors = new WeakSet();
        } else withSecondaryCleanupFailure(this.#failure.owner, dependency);
        this.#reportedErrors.add(dependency);
      }
    }
    if (failure.cleanupIncomplete) throw failure;
    if (this.#delegated?.cleanupIncomplete) throw this.#delegated;
  }
}

export class SetupCleanupOwner {
  readonly #children: ReadonlyMap<SetupCleanupTask, SetupCleanupChild>;
  #closing: Promise<AnalysisError | undefined> | undefined;

  constructor(tasks: readonly SetupCleanupTask[]) {
    this.#children = new Map(
      tasks.map((task) => [task, new SetupCleanupChild(task)]),
    );
  }

  admit(task: SetupCleanupTask): void {
    const child = this.#children.get(task);
    if (child === undefined)
      throw new TypeError("Cleanup task is not owned by this setup host");
    child.admit();
  }

  close(): Promise<AnalysisError | undefined> {
    if (this.#closing !== undefined) return this.#closing;
    // Publish the join point first, but still seal every child synchronously.
    let begin!: (result: Promise<AnalysisError | undefined>) => void;
    const shared = new Promise<AnalysisError | undefined>((resolve) => {
      begin = resolve;
    });
    const attempt = shared.finally(() => {
      if (this.#closing === attempt) this.#closing = undefined;
    });
    this.#closing = attempt;
    begin(this.#attempt());
    return attempt;
  }

  async #attempt(): Promise<AnalysisError | undefined> {
    const children = [...this.#children.values()];
    do {
      await Promise.allSettled(children.map((child) => child.close()));
    } while (children.some((child) => child.hasNewGeneration));
    const failures = children.flatMap((child) => {
      const failure = child.failure;
      return failure === undefined ? [] : [failure];
    });
    const owners = failures.map(({ owner }) => owner);
    const [first, ...others] = owners;
    if (first === undefined) return undefined;
    const observation: AnalysisCleanupObservation = {
      reason: failures.map((failure) => failure.reason).join("; "),
      resources: [
        ...new Set(owners.flatMap((owner) => owner.cleanupResources)),
      ],
    };
    const error = withInheritedCleanupOwnership(
      setupCleanupReport(
        new AggregateError(
          failures.map((failure) => failure.cause),
          "Setup child cleanup failures",
          {
            cause: new AggregateError(
              owners,
              "Setup cleanup ownership reports",
            ),
          },
        ),
        observation,
      ),
      first,
      ...others,
    );
    return error.cleanupIncomplete ? error : undefined;
  }
}
