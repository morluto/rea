import { constants } from "node:fs";
import { open } from "node:fs/promises";

type FifoReadOutcome<T> =
  | { state: "completed"; result: T }
  | { state: "timed-out" };

export const readWithoutFifoWriter = async <T>(
  fifoPath: string,
  read: () => Promise<T>,
): Promise<FifoReadOutcome<T>> => {
  const pending = read();
  let timeout: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending.then((result): FifoReadOutcome<T> => ({
        state: "completed",
        result,
      })),
      new Promise<FifoReadOutcome<T>>((resolve) => {
        timeout = setTimeout(() => resolve({ state: "timed-out" }), 1_000);
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    const writer = await open(
      fifoPath,
      constants.O_RDWR | constants.O_NONBLOCK,
    );
    await writer.close();
    await pending;
  }
};
