/**
 * Node reports Termux as `android`. Its kernel, `/proc` layout, POSIX process
 * groups and procps `ps` follow the Linux contracts that REA's process
 * ownership and doctor checks rely on, so those checks treat `android` as
 * Linux. Browser launch keeps its own Android-specific handling.
 */
export const linuxCompatiblePlatform = (
  platform: NodeJS.Platform,
): NodeJS.Platform => (platform === "android" ? "linux" : platform);

/** Whether the platform follows Linux process, `/proc` and `ps` contracts. */
export const isLinuxCompatiblePlatform = (platform: NodeJS.Platform): boolean =>
  linuxCompatiblePlatform(platform) === "linux";
