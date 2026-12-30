export function satisfiesNodeRange(range: string, version: string): boolean;

export function unsupportedRuntimeMessage(
  range: string,
  version: string,
  bunVersion?: string,
): string | undefined;
