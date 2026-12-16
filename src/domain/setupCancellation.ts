import { cancelledBy } from "./analysisErrorCore.js";

export const assertSetupActive = (
  signal?: AbortSignal,
  failure?: string,
): void => {
  if (signal?.aborted)
    throw cancelledBy(
      "setup",
      signal,
      failure === undefined ? {} : { diagnostics: { setup_failure: failure } },
    );
};
