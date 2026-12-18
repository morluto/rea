import { awaitAcknowledgement } from "../fixtures/lifecycleAcknowledgement.js";

export interface PhaseArrival<T = void> {
  arrive(value: T): void;
  reached(operation: Promise<unknown>, boundary: string): Promise<T>;
}

export const phaseArrival = <T = void>(): PhaseArrival<T> => {
  let arrive!: (value: T) => void;
  const arrived = new Promise<T>((resolve) => {
    arrive = resolve;
  });
  return {
    arrive,
    reached: async (operation, boundary) => {
      await awaitAcknowledgement(arrived, operation, boundary);
      return arrived;
    },
  };
};

export interface PhaseGate<T = void, R = void> {
  hold(value: T): Promise<R>;
  reached(operation: Promise<unknown>, boundary: string): Promise<T>;
  release(value: R): void;
  reject(error: unknown): void;
}

export const phaseGate = <T = void, R = void>(): PhaseGate<T, R> => {
  const arrival = phaseArrival<T>();
  let release!: (value: R) => void;
  let reject!: (error: unknown) => void;
  const released = new Promise<R>((resolve, refuse) => {
    release = resolve;
    reject = refuse;
  });
  released.catch(() => {});
  return {
    hold: (value) => {
      arrival.arrive(value);
      return released.then((outcome) => outcome);
    },
    reached: arrival.reached,
    release,
    reject,
  };
};

export interface ControlledCleanup {
  readonly attempts: number;
  allow(): void;
  close(release?: () => unknown): Promise<void>;
}

export const controlledCleanup = ({
  refused = false,
  failure = new Error("controlled cleanup refusal"),
}: {
  readonly refused?: boolean;
  readonly failure?: unknown;
} = {}): ControlledCleanup => {
  let attempts = 0;
  let refusing = refused;
  return {
    get attempts() {
      return attempts;
    },
    allow: () => {
      refusing = false;
    },
    close: async (release) => {
      attempts++;
      if (refusing) throw failure;
      await release?.();
    },
  };
};

export const cancelDuringCleanup =
  <T>(
    controller: AbortController,
    reason: unknown,
    cleanup?: () => T | Promise<T>,
  ): (() => Promise<T | undefined>) =>
  async () => {
    controller.abort(reason);
    return cleanup?.();
  };

export const failureLeaves = (reason: unknown): unknown[] =>
  reason instanceof AggregateError
    ? reason.errors.flatMap(failureLeaves)
    : [reason];

export const observeOutcome = <Value>(operation: Promise<Value>) =>
  operation.then(
    (value) => ({ ok: true as const, value }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );

export const settledCause = (operation: Promise<unknown>): Promise<unknown> =>
  operation.then(
    () => undefined,
    (cause: unknown) => cause,
  );
