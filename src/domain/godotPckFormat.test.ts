import { expect, it } from "vitest";

import {
  GODOT_PCK_HEADER_PREFIX_BYTES,
  godotPckDataStartsAfterHeader,
  godotPckHeaderEnd,
  observeGodotPckHeader,
} from "./godotPckFormat.js";
import {
  buildGodotPck,
  buildGodotPck1,
} from "../../tests/fixtures/godotPck.js";

const observeWhole = (bytes: Buffer) =>
  observeGodotPckHeader(bytes, bytes.length);

it.each([
  [1, 84],
  [2, 96],
  [3, 104],
  [4, 104],
] as const)("admits data at the format %i header boundary", (version, size) => {
  const packStart = 23;
  expect(
    godotPckDataStartsAfterHeader(packStart, version, packStart + size - 1),
  ).toBe(false);
  expect(
    godotPckDataStartsAfterHeader(packStart, version, packStart + size),
  ).toBe(true);
});

it("does not claim bytes without the GDPC magic", () => {
  expect(observeWhole(Buffer.from("GPCG"))).toBeUndefined();
  expect(observeWhole(Buffer.alloc(0))).toBeUndefined();
  expect(observeWhole(Buffer.from("G"))).toBeUndefined();
  expect(observeWhole(Buffer.from("GDX"))).toBeUndefined();
  expect(observeGodotPckHeader(Buffer.from("GDP"), 64)).toBeUndefined();
});

it.each([2, 3])(
  "reports a whole pack cut to %i magic bytes as a short header",
  (length) => {
    expect(observeWhole(Buffer.from("GDPC").subarray(0, length))).toEqual({
      state: "truncated",
      availableBytes: length,
      requiredBytes: 84,
    });
  },
);

it.each([1, 2, 3, 4] as const)(
  "reports a short format %i header with the version-specific required size",
  (version) => {
    const pack =
      version === 1
        ? buildGodotPck1([{ path: "a.gd", data: "x" }])
        : buildGodotPck(version, [{ path: "a.gd", data: "x" }]);
    const required = godotPckHeaderEnd(0, version);
    expect(GODOT_PCK_HEADER_PREFIX_BYTES).toBe(104);
    expect(observeWhole(pack.subarray(0, required - 1))).toEqual({
      state: "truncated",
      availableBytes: required - 1,
      requiredBytes: required,
    });
    expect(observeWhole(pack.subarray(0, required))).toEqual({
      state: "complete",
      facts: {
        formatVersion: version,
        engineMajor: version === 1 ? 3 : 4,
        engineMinor: version === 1 ? 5 : 6,
        enginePatch: version === 1 ? 0 : 1,
      },
    });
  },
);

it("reports the smallest supported header before the version field is present", () => {
  const pack = buildGodotPck(4, [{ path: "a.gd", data: "x" }]);
  expect(observeWhole(pack.subarray(0, 4))).toEqual({
    state: "truncated",
    availableBytes: 4,
    requiredBytes: 84,
  });
  expect(observeWhole(pack.subarray(0, 7))).toEqual({
    state: "truncated",
    availableBytes: 7,
    requiredBytes: 84,
  });
});

it("reports an unsupported format version once the version field is readable", () => {
  const pack = buildGodotPck(4, [{ path: "a.gd", data: "x" }]);
  const unsupported = Buffer.from(pack);
  unsupported.writeUInt32LE(5, 4);
  expect(observeWhole(unsupported.subarray(0, 8))).toEqual({
    state: "unsupported-version",
    formatVersion: 5,
  });
  expect(observeWhole(unsupported.subarray(0, 103))).toEqual({
    state: "unsupported-version",
    formatVersion: 5,
  });
});
