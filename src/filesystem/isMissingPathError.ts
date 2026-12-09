/** Node reports a missing entry or a path component that is not a directory. */
export const isMissingPathError = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  (cause.code === "ENOENT" || cause.code === "ENOTDIR");
