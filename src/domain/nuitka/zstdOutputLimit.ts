/**
 * Shared zstd inflate ceiling helper for the Nuitka domain parsers: one place
 * that recognizes Node's signal for a synchronous inflate stopped by
 * `maxOutputLength`, so every ceiling binds the inflate itself instead of
 * being checked after the whole output was materialized.
 */

/** Node's error code for an inflate that `maxOutputLength` stopped. */
const ZSTD_OUTPUT_LIMIT_CODE = "ERR_BUFFER_TOO_LARGE";

/** Whether a synchronous inflate stopped at its `maxOutputLength` ceiling
 * rather than failing on the frame itself. */
export const zstdOutputLimitReached = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  cause.code === ZSTD_OUTPUT_LIMIT_CODE;
