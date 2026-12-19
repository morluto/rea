import { describe, expect, it } from "vitest";

import { pe } from "./binaryTarget.fixture.js";
import {
  decodePeMachine,
  peOptionalHeaderMagic,
  peSubjectArchitecture,
  readPeOptionalHeader,
} from "./peMachine.js";

describe("PE SuperH machine decoding", () => {
  it("maps COFF machine 0x01a6 to sh4", () => {
    expect(decodePeMachine(0x01a6)).toEqual({
      architecture: "sh4",
      nativeOsOverride: false,
    });
    expect(peOptionalHeaderMagic("sh4")).toBe(0x10b);
    expect(peSubjectArchitecture(0x01a6, "pe32")).toBe("sh4");
    expect(peSubjectArchitecture(0x01a6, "pe32-plus")).toBeUndefined();
  });

  it.each([0x01a2, 0x01a3, 0x01a4, 0x01a8, 0xffff] as const)(
    "leaves unsupported SuperH or unknown machine %s undecoded",
    (machine) => {
      expect(decodePeMachine(machine)).toBeUndefined();
    },
  );

  it("requires a PE32 optional header for SH4 machines", () => {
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
