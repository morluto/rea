import { describe, expect, it } from "vitest";

import { pe } from "./binaryTarget.fixture.js";
import {
  decodePeMachine,
  peOptionalHeaderMagic,
  peSubjectArchitecture,
  readPeOptionalHeader,
} from "./peMachine.js";

describe("PE SuperH machine decoding", () => {
  it.each([
    [0x01a2, "sh3"],
    [0x01a3, "sh3"],
    [0x01a4, "sh3"],
    [0x01a6, "sh4"],
  ] as const)("maps COFF machine %s to %s", (machine, architecture) => {
    expect(decodePeMachine(machine)).toEqual({
      architecture,
      nativeOsOverride: false,
    });
    expect(peOptionalHeaderMagic(architecture)).toBe(0x10b);
    expect(peSubjectArchitecture(machine, "pe32")).toBe(architecture);
    expect(peSubjectArchitecture(machine, "pe32-plus")).toBeUndefined();
  });

  it("leaves SH5 and unknown machines undecoded", () => {
    expect(decodePeMachine(0x01a8)).toBeUndefined();
    expect(decodePeMachine(0xffff)).toBeUndefined();
  });

  it("requires a PE32 optional header for SuperH machines", () => {
    const bytes = pe(0x01a6);
    const optional = bytes.subarray(64 + 24);
    expect(readPeOptionalHeader(optional, 0x01a6)).toMatchObject({
      ok: true,
      value: { machine: { architecture: "sh4", nativeOsOverride: false } },
    });
    optional.writeUInt16LE(0x20b, 0);
    expect(readPeOptionalHeader(optional, 0x01a6)).toEqual({
      ok: false,
      error: {
        kind: "malformed",
        message: "PE optional-header magic does not match its architecture",
      },
    });
  });
});
