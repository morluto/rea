export interface NativeRuntimeCleanupFailure<Runtime> {
  readonly runtime: Runtime;
  readonly cause: unknown;
}

/** Release each pending runtime once, retaining failures for the owner's next retry. */
export const retryNativeRuntimeCleanup = async <
  Runtime extends { close(): Promise<void> },
>(
  pending: Set<Runtime>,
): Promise<Array<NativeRuntimeCleanupFailure<Runtime>>> => {
  const failures: Array<NativeRuntimeCleanupFailure<Runtime>> = [];
  for (const runtime of pending) {
    try {
      await runtime.close();
      pending.delete(runtime);
    } catch (cause: unknown) {
      failures.push({ runtime, cause });
    }
  }
  return failures;
};
