export interface ProgressUpdate {
  readonly phase: string;
  readonly completed: number;
  readonly total: number | null;
  readonly message: string;
  readonly terminal?: boolean;
  readonly runId?: string;
  readonly pending?: number;
  readonly percent?: number;
  readonly etaSeconds?: number;
  readonly checkpointSource?:
    | "completed_cache"
    | "pending_queue"
    | "fresh_analysis";
  readonly checkpointSha256?: string;
  readonly stream?: string;
}

export interface ProgressReporter {
  report(update: ProgressUpdate): Promise<void>;
}

export interface OwnedProgressReporter extends ProgressReporter {
  close(): void;
}

export interface ProgressTimer {
  cancel(): void;
}

const processTimer = (callback: () => void, delayMs: number): ProgressTimer => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
};

export const createProgressReporter = (
  sink: (
    update: ProgressUpdate & { readonly sequence: number },
  ) => Promise<void>,
  options: {
    readonly minimumIntervalMs?: number;
    readonly streamIntervalMs?: number;
    readonly now?: () => number;
    readonly schedule?: (
      callback: () => void,
      delayMs: number,
    ) => ProgressTimer;
  } = {},
): OwnedProgressReporter => {
  const minimumIntervalMs = options.minimumIntervalMs ?? 100;
  const { streamIntervalMs } = options;
  const now = options.now ?? (() => performance.now());
  const schedule = options.schedule ?? processTimer;
  let lastCompleted = -1;
  const lastSentAt = new Map<string, number>();
  let sequence = 0;
  let waiting: ProgressTimer | undefined;
  let deferredFailure: { readonly cause: unknown } | undefined;
  let closed = false;

  const send = async (update: ProgressUpdate, key: string, at: number) => {
    waiting?.cancel();
    waiting = undefined;
    lastSentAt.set(key, at);
    sequence += 1;
    await sink({ ...update, sequence });
  };
  const throwDeferredFailure = () => {
    if (deferredFailure === undefined) return;
    const { cause } = deferredFailure;
    deferredFailure = undefined;
    throw cause;
  };

  return {
    async report(update) {
      throwDeferredFailure();
      if (!Number.isFinite(update.completed) || update.completed < 0)
        throw new TypeError("Progress completed must be a nonnegative number");
      if (update.total !== null && !Number.isFinite(update.total))
        throw new TypeError("Progress total must be finite or null");
      if (update.total !== null && update.total < update.completed)
        throw new TypeError("Progress total cannot be less than completed");
      if (update.completed < lastCompleted)
        throw new TypeError("Progress cannot move backwards");
      lastCompleted = update.completed;
      if (closed) return;
      const observedAt = now();
      const streamed =
        streamIntervalMs !== undefined && update.stream !== undefined;
      const key = streamed ? `stream:${String(update.stream)}` : update.phase;
      const intervalMs = streamed ? streamIntervalMs : minimumIntervalMs;
      const windowEnd =
        (lastSentAt.get(key) ?? Number.NEGATIVE_INFINITY) + intervalMs;
      if (update.terminal === true || observedAt >= windowEnd) {
        await send(update, key, observedAt);
        return;
      }
      if (!streamed) return;
      waiting?.cancel();
      waiting = schedule(() => {
        waiting = undefined;
        if (closed) return;
        send(update, key, now()).catch((cause: unknown) => {
          deferredFailure ??= { cause };
        });
      }, windowEnd - observedAt);
    },
    close() {
      closed = true;
      waiting?.cancel();
      waiting = undefined;
    },
  };
};

export const silentProgressReporter: ProgressReporter = {
  report: () => Promise.resolve(),
};
