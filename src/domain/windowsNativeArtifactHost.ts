/** The packaged addon must match the OS and architecture of the running Node process. */
export const WINDOWS_NATIVE_HOST = {
  platform: "win32",
  architecture: "x64",
} as const;

export const windowsNativeHostSupported = (host: {
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
}): boolean =>
  host.platform === WINDOWS_NATIVE_HOST.platform &&
  host.architecture === WINDOWS_NATIVE_HOST.architecture;
