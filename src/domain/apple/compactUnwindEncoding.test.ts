import { expect, it } from "vitest";

import {
  compactUnwindArchitecture,
  decodeCompactUnwindEncoding,
} from "./compactUnwindEncoding.js";

it.each([
  ["x86_64", 0x01020021, "rbp_frame"],
  ["x86_64", 0x020e1800, "stack_immediate"],
  ["x86_64", 0x03044400, "stack_indirect"],
  ["x86_64", 0x04000018, "dwarf"],
  ["x86_64", 0x05000000, "unknown"],
  ["x86_64", 0x00000001, "unknown"],
  ["x86_64", 0x00000000, "none"],
  ["arm64", 0x02001000, "frameless"],
  ["arm64", 0x03000120, "dwarf"],
  ["arm64", 0x04000001, "frame"],
  ["arm64", 0x01000000, "unknown"],
  ["arm64", 0x40000000, "none"],
] as const)(
  "decodes %s encoding %i as mode %s",
  (architecture, encoding, mode) => {
    expect(decodeCompactUnwindEncoding(encoding, architecture).mode).toBe(mode);
  },
);

it("reads the architecture-independent flag bits separately", () => {
  expect(decodeCompactUnwindEncoding(0x54000000, "arm64")).toEqual({
    mode: "frame",
    functionStart: true,
    hasLsda: true,
    personalityIndex: 1,
    dwarfFdeOffset: null,
  });
  expect(decodeCompactUnwindEncoding(0xb1000000, "x86_64")).toEqual({
    mode: "rbp_frame",
    functionStart: false,
    hasLsda: false,
    personalityIndex: 3,
    dwarfFdeOffset: null,
  });
});

it("takes the DWARF mode and its FDE offset from the image architecture", () => {
  expect(decodeCompactUnwindEncoding(0x04abcdef, "x86_64").dwarfFdeOffset).toBe(
    0xabcdef,
  );
  expect(
    decodeCompactUnwindEncoding(0x04abcdef, "arm64").dwarfFdeOffset,
  ).toBeNull();
  expect(decodeCompactUnwindEncoding(0x03abcdef, "arm64").dwarfFdeOffset).toBe(
    0xabcdef,
  );
});

it("names only architectures whose encoding layout it decodes", () => {
  expect(compactUnwindArchitecture("x86_64")).toBe("x86_64");
  expect(compactUnwindArchitecture("arm64")).toBe("arm64");
  for (const other of ["x86", "arm", "arm64_32", null])
    expect(compactUnwindArchitecture(other)).toBeUndefined();
});
