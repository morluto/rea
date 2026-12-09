/**
 * Path syntax that Windows destination materialization refuses before touching
 * the filesystem: backslashes (path separators), colons (NTFS alternate data
 * streams), and U+0001-U+001F control characters.
 */
export const windowsDestinationPathIssue = (
  path: string,
): "backslash" | "colon" | "control" | undefined => {
  if (path.includes("\\")) return "backslash";
  if (path.includes(":")) return "colon";
  if (/[\u0001-\u001f]/u.test(path)) return "control";
  return undefined;
};

/**
 * Windows-reserved filename characters beyond those already refused by
 * {@link windowsDestinationPathIssue} (`\`, `:`, U+0001-U+001F) and POSIX (`/`, NUL).
 */
const WINDOWS_RESERVED_FILENAME_CHARACTER = /[*?"<>|]/u;

/**
 * Whether a destination name holds a character Win32 refuses in a file name,
 * so the recorded name cannot be materialized as itself.
 */
export const hasWindowsReservedFilenameCharacter = (name: string): boolean =>
  WINDOWS_RESERVED_FILENAME_CHARACTER.test(name);

/**
 * Whether a name ends in a dot or space. Win32 path normalization drops them,
 * so a name such as `name.` that the filesystem stores literally (Node writes
 * through `\\?\` paths) is opened as `name` by other Win32 programs.
 */
export const hasWindowsTrailingDotOrSpace = (name: string): boolean =>
  /[. ]$/u.test(name);

/**
 * Whether a name is exactly `NUL`. Win32 path normalization maps a final
 * `NUL` segment to the null device, so a file Node creates literally is
 * opened as the device (or as missing) by other Win32 programs.
 */
export const isWindowsNullDeviceName = (name: string): boolean =>
  /^nul$/iu.test(name);

/** Windows device-name stems shared by path and bundle-name validation. */
export const WINDOWS_DEVICE_NAME_STEMS =
  "con|conin\\$|conout\\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]";
/**
 * Older Windows versions also reserve these stems before an extension.
 * A portable segment must satisfy that rule, including spaces before the dot.
 */
const WINDOWS_RESERVED_DEVICE_NAME = new RegExp(
  `^(?:${WINDOWS_DEVICE_NAME_STEMS})(?: *\\.|$)`,
  "iu",
);

/**
 * Whether a single path segment is portable across POSIX and Windows
 * destinations: nonempty, not `.` or `..`, free of `/` and NUL, admitted by
 * the shared Windows destination rules ({@link windowsDestinationPathIssue}),
 * free of other Windows-reserved characters (`* ? " < > |`), not a Windows
 * reserved device name, and without a trailing dot or space.
 */
export const isPortablePathSegment = (segment: string): boolean =>
  segment.length > 0 &&
  segment !== "." &&
  segment !== ".." &&
  !segment.includes("/") &&
  !segment.includes("\0") &&
  windowsDestinationPathIssue(segment) === undefined &&
  !WINDOWS_RESERVED_FILENAME_CHARACTER.test(segment) &&
  !WINDOWS_RESERVED_DEVICE_NAME.test(segment) &&
  !hasWindowsTrailingDotOrSpace(segment);
