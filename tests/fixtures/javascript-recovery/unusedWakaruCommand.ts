/** The resolver result for tests that supply their own Wakaru execution. */
export const unusedWakaruCommand = async () => ({
  command: {
    invocationPath: "/unused/wakaru",
    resolvedPath: "/unused/wakaru",
  },
  limiter: {
    invocationPath: "/unused/prlimit",
    resolvedPath: "/unused/prlimit",
  },
  sha256: "a".repeat(64),
  bytes: 1,
});
