export const windowsDestinationPathIssue = (
  path: string,
): "backslash" | "colon" | "control" | undefined => {
  if (path.includes("\\")) return "backslash";
  if (path.includes(":")) return "colon";
  if (/[\u0001-\u001f]/u.test(path)) return "control";
  return undefined;
};

const WINDOWS_RESERVED_FILENAME_CHARACTER = /[*?"<>|]/u;

export const hasWindowsReservedFilenameCharacter = (name: string): boolean =>
  WINDOWS_RESERVED_FILENAME_CHARACTER.test(name);

export const hasWindowsTrailingDotOrSpace = (name: string): boolean =>
  /[. ]$/u.test(name);

export const isWindowsNullDeviceName = (name: string): boolean =>
  /^nul$/iu.test(name);

export const WINDOWS_DEVICE_NAME_STEMS =
  "con|conin\\$|conout\\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]";
const WINDOWS_RESERVED_DEVICE_NAME = new RegExp(
  `^(?:${WINDOWS_DEVICE_NAME_STEMS})(?: *\\.|$)`,
  "iu",
);

export const isWindowsReservedDeviceName = (name: string): boolean =>
  WINDOWS_RESERVED_DEVICE_NAME.test(name);

export const isPortablePathSegment = (segment: string): boolean =>
  segment.length > 0 &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("/") &&
  !segment.includes("\0") &&
  windowsDestinationPathIssue(segment) === undefined &&
  !WINDOWS_RESERVED_FILENAME_CHARACTER.test(segment) &&
  !isWindowsReservedDeviceName(segment) &&
  !hasWindowsTrailingDotOrSpace(segment);
