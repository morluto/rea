export interface HostPlatform {
  readonly platform: NodeJS.Platform;
  readonly architecture: NodeJS.Architecture;
}

export const HOST_PLATFORM: HostPlatform = Object.freeze({
  platform: process.platform,
  architecture: process.arch,
});
