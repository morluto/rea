export const TEXT_FORMAT_PROBE_BYTES = 8 * 1024;

const UTF8_SIGNATURE = [0xef, 0xbb, 0xbf];
const UTF16_SIGNATURES = [
  [0xff, 0xfe],
  [0xfe, 0xff],
];
const PADDING = new Set([0x00, 0x09, 0x0a, 0x0d, 0x20]);

export const textFormatProbeWindow = (
  prefix: Uint8Array,
  opening: "<" | "{",
): Uint8Array | undefined => {
  const window = prefix.subarray(0, TEXT_FORMAT_PROBE_BYTES);
  const signature = [UTF8_SIGNATURE, ...UTF16_SIGNATURES].find((bytes) =>
    bytes.every((byte, index) => window[index] === byte),
  );
  let start = signature?.length ?? 0;
  while (PADDING.has(window[start] ?? -1)) start += 1;
  return window[start] === opening.charCodeAt(0) ? window : undefined;
};
