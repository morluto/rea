import { expect, it } from "vitest";
import { swfSignature, truncatedSwfSignature } from "./swfSignature.js";

it.each([
  ["F", "FWS"],
  ["C", "CWS"],
  ["Z", "ZWS"],
  ["FW", "FWS"],
  ["CW", "CWS"],
  ["ZW", "ZWS"],
] as const)(
  "recognizes a complete one- or two-byte SWF signature prefix %s",
  (prefix, signature) => {
    const bytes = Buffer.from(prefix);
    expect(truncatedSwfSignature(bytes, bytes.length)).toBe(signature);
  },
);

it.each([
  ["", 0],
  ["G", 1],
  ["FX", 2],
  ["FWX", 3],
] as const)(
  "does not recognize a non-prefix or complete-looking SWF input %j",
  (text, expectedFileSize) => {
    const bytes = Buffer.from(text);
    expect(truncatedSwfSignature(bytes, expectedFileSize)).toBeUndefined();
  },
);

it("requires the prefix to be the whole declared file", () => {
  expect(truncatedSwfSignature(Buffer.from("FW"), 3)).toBeUndefined();
});

it("keeps recognizing complete signatures", () => {
  expect(swfSignature(Buffer.from("FWS"))).toBe("FWS");
});
