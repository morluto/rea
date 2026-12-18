const ZSTD_OUTPUT_LIMIT_CODE = "ERR_BUFFER_TOO_LARGE";

export const zstdOutputLimitReached = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  "code" in cause &&
  cause.code === ZSTD_OUTPUT_LIMIT_CODE;
