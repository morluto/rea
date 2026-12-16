import { addAbortListener } from "node:events";
import { Deadline } from "../domain/deadline.js";

/** How a wait for one file-system step ended. */
export type FileStepOutcome<Value> =
  | { readonly status: "fulfilled"; readonly value: Value }
  | { readonly status: "rejected"; readonly cause: unknown }
  | {
      readonly status: "interrupted";
      readonly by: "cancellation" | "deadline";
    };

/** One deadline and abort listener shared by every step of a file task. */
export interface FileDeadline {
  /** How the deadline or cancellation ended the task, once one has. */
  readonly ended: "cancellation" | "deadline" | undefined;
  /**
   * Start one step, unless the task has already ended, and wait for it until
   * it settles or the task ends. A file-system call cannot be cancelled, so a
   * step the task stops waiting for keeps running until its mount answers.
   */
  readonly run: <Value>(
    start: () => Promise<Value>,
  ) => Promise<FileStepOutcome<Value>>;
  readonly release: () => void;
}

export const fileDeadline = (
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): FileDeadline => {
  const budget =
    timeoutMs === undefined ? undefined : Deadline.after(timeoutMs);
  let ended: "cancellation" | "deadline" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abortListener: Disposable | undefined;
  const disposeAbort = (): void => {
    abortListener?.[Symbol.dispose]();
    abortListener = undefined;
  };
  type Reason = "cancellation" | "deadline";
  // A shared pending promise would retain one reaction per completed step.
  const waiters = new Set<(by: Reason) => void>();
  const interrupt = (by: Reason): void => {
    if (ended !== undefined) return;
    ended = by;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    disposeAbort();
    for (const notify of waiters) notify(by);
    waiters.clear();
  };
  const checkDeadline = () => {
    if (ended === undefined && budget?.expired()) interrupt("deadline");
    return ended;
  };
  const arm = (): void => {
    if (budget !== undefined && checkDeadline() === undefined)
      timer = setTimeout(arm, budget.remainingMs());
  };
  const cancel = (): void => {
    if (checkDeadline() === undefined) interrupt("cancellation");
  };
  if (signal?.aborted === true) {
    interrupt("cancellation");
  } else {
    arm();
    if (ended === undefined && signal !== undefined)
      abortListener = addAbortListener(signal, cancel);
  }
  return {
    get ended() {
      return checkDeadline();
    },
    run: async <Value>(start: () => Promise<Value>) => {
      const stopped = checkDeadline();
      if (stopped !== undefined)
        return { status: "interrupted", by: stopped } as const;
      let step: Promise<Value>;
      try {
        step = start();
      } catch (cause) {
        return { status: "rejected", cause } as const;
      }
      let notify: ((by: Reason) => void) | undefined;
      const promise = new Promise<Reason>((resolve) => {
        if (ended !== undefined) resolve(ended);
        else {
          notify = resolve;
          waiters.add(resolve);
        }
      });
      try {
        return await Promise.race([
          step.then(
            (value): FileStepOutcome<Value> => {
              const by = checkDeadline();
              return by === undefined
                ? { status: "fulfilled", value }
                : { status: "interrupted", by };
            },
            (cause: unknown): FileStepOutcome<Value> => ({
              status: "rejected",
              cause,
            }),
          ),
          promise.then((by): FileStepOutcome<Value> => ({
            status: "interrupted",
            by,
          })),
        ]);
      } finally {
        if (notify !== undefined) waiters.delete(notify);
      }
    },
    release: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      disposeAbort();
    },
  };
};
