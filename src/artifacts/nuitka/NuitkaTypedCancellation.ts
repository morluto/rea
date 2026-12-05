/** Artifact-layer cancellation boundary for the Nuitka recognition entry
 * points. Domain parsers rethrow a caller's abort reason as-is, because the
 * typed reader cancellation lives outside the domain; an entry point wraps
 * its work here so a cancelled caller receives the typed cancellation while
 * every other failure passes through unchanged. */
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
