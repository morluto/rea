const NPX_CACHE_KEY_HEX_DIGITS = 16;
const HEX_DIGITS = /^[a-f0-9]+$/u;

export const hexDigits = (
  segment: string | undefined,
  width: number,
): boolean =>
  segment !== undefined && segment.length === width && HEX_DIGITS.test(segment);

export const segmentAt = (
  segments: readonly string[],
  index: number,
): string | undefined => (index >= 0 ? segments[index] : undefined);

export const packageRunnerSegments = (
  path: string,
  platform: NodeJS.Platform,
): readonly string[] =>
  (platform === "win32" ? path.replace(/\\/gu, "/").toLowerCase() : path)
    .split("/")
    .filter((segment) => segment.length > 0);

export const npxCache = (
  segments: readonly string[],
  modules: number,
): boolean =>
  segmentAt(segments, modules - 2) === "_npx" &&
  hexDigits(segmentAt(segments, modules - 1), NPX_CACHE_KEY_HEX_DIGITS);
