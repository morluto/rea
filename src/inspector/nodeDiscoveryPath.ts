export const isLosslessNodeDiscoveryPath = (
  path: string,
  platform: NodeJS.Platform,
): boolean =>
  platform !== "win32" && path.startsWith("/") && !/[_"\\]/u.test(path);
