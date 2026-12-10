export function importSelectedRuntime<
  T extends Record<string, unknown> = Record<string, unknown>,
>(
  runtimeRoot: string,
  distModule: string,
  exportNames: readonly string[],
): Promise<T>;
