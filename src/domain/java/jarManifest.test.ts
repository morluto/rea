import { expect, it } from "vitest";
import { parseJarMultiRelease } from "./jarManifest.js";

const enabled = "Multi-Release: true";
const line = (length: number) => `P: ${"p".repeat(length - 3)}`;

it.each([
  [
    "folded value without a contiguous match",
    "Multi-Release: tr\r\n ue\r\n",
    false,
  ],
  [
    "folded value with a contiguous match",
    "X: Multi-Release: true\nMulti-Release: tr\n ue\n",
    true,
  ],
  ["continued comment", "Comment: x\n Multi-Release: true\n", false],
  ["orphan continuation", " text\nMulti-Release: true\n", undefined],
  ["case-insensitive attribute", "multi-RELEASE: True\r\r", true],
  ["untrimmed value", "Multi-Release: true \n", false],
  ["unterminated final line", "Multi-Release: true", false],
  [
    "later false declaration",
    "Multi-Release: true\nMulti-Release: false\n",
    false,
  ],
  [
    "later true declaration",
    "Multi-Release: false\nMulti-Release: true\n",
    true,
  ],
  ["510 bytes and CRLF", line(510) + "\r\n" + enabled + "\r\n", true],
  ["511 bytes and CRLF", line(511) + "\r\n" + enabled + "\r\n", false],
  [
    "512 bytes before terminator",
    enabled + "\r\n" + line(512) + "\r\n",
    undefined,
  ],
] as const)(
  "reads the JDK main section with %s",
  (_name, manifest, expected) => {
    expect(parseJarMultiRelease(Buffer.from(manifest))).toBe(expected);
  },
);

it("keeps a CRLF split across the 8192-byte buffer in the same logical line", () => {
  const start = (line(480) + "\r\n").repeat(16);
  const beforeCr = start + line(8191 - start.length);
  expect(beforeCr).toHaveLength(8191);
  expect(
    parseJarMultiRelease(Buffer.from(beforeCr + "\r\n" + enabled + "\r\n")),
  ).toBe(true);
});
