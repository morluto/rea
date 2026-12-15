import { expect, it } from "vitest";

import { hasEvtxHeader } from "./evtxArchiveFormat.js";

const header = Buffer.from("ElfFile\0", "latin1");

it("recognizes the eight-byte EVTX file signature", () => {
  expect(hasEvtxHeader(header)).toBe(true);
});

it("does not recognize a prefix shorter than the signature", () => {
  expect(hasEvtxHeader(header.subarray(0, 7))).toBe(false);
});

it("does not recognize a different byte inside the signature", () => {
  const wrong = Buffer.from(header);
  wrong[4] = 0x49; // I instead of i
  expect(hasEvtxHeader(wrong)).toBe(false);
});
