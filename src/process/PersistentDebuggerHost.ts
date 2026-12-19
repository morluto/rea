export const persistentDebuggerHostSupported = (
  platform: NodeJS.Platform,
): boolean => platform === "linux";
