/**
 * Node reports Termux as `android`, but other Android hosts do not provide
 * the Linux kernel, `/proc` layout, POSIX process groups and procps `ps`
 * contracts REA relies on. Only an Android host identified as Termux by its
 * environment is Linux-compatible here. Browser launch keeps its own
 * Android-specific handling.
 */
export type HostEnvironment = Readonly<Record<string, string | undefined>>;

/** Whether an Android host is Termux, per its version or installation prefix. */
export const isTermuxHost = (
  platform: NodeJS.Platform,
  environment: HostEnvironment = process.env,
): boolean =>
  platform === "android" &&
  (environment.TERMUX_VERSION !== undefined ||
    environment.PREFIX?.includes("/com.termux/") === true);

export const linuxCompatiblePlatform = (
  platform: NodeJS.Platform,
  environment: HostEnvironment = process.env,
): NodeJS.Platform =>
  isTermuxHost(platform, environment) ? "linux" : platform;

/** Whether the host follows Linux process, `/proc` and `ps` contracts. */
export const isLinuxCompatiblePlatform = (
  platform: NodeJS.Platform,
  environment: HostEnvironment = process.env,
): boolean => platform === "linux" || isTermuxHost(platform, environment);
