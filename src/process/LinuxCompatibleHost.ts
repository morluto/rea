export type HostEnvironment = Readonly<Record<string, string | undefined>>;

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

export const isLinuxCompatiblePlatform = (
  platform: NodeJS.Platform,
  environment: HostEnvironment = process.env,
): boolean => platform === "linux" || isTermuxHost(platform, environment);
