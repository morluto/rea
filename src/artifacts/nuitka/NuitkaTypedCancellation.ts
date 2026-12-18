import { abortIfNeeded } from "../../resources/index.js";

export const withTypedCancellation = async <T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  try {
    return await run();
  } catch (cause) {
    abortIfNeeded(signal);
    throw cause;
  }
};
