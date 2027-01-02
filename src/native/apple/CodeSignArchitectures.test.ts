import { describe, expect, it } from "vitest";
import {
  codeSignSliceInventory,
  reportedCodeSignArchitectures,
} from "./CodeSignArchitectures.js";

describe("codesign architectures", () => {
  const fallback = ["arm64", "x86"];

  it("keeps missing and shadowed slice identities distinct", () => {
    const first = {
      offset: 0,
      size: 20,
      cpuType: 0x0100000c,
      cpuSubtype: 0xc100000c,
    };
    const duplicate = { ...first, offset: 20, cpuSubtype: 0x8000000c };
    expect(codeSignSliceInventory(undefined, 0)).toEqual({
      selected: { status: "absent" },
      architectures: [],
      unknownSlices: true,
    });
    expect(codeSignSliceInventory([first, duplicate], 40)).toEqual({
      selected: { status: "absent" },
      architectures: [],
      unknownSlices: true,
    });
    expect(codeSignSliceInventory([first, duplicate], 20)).toEqual({
      selected: { status: "unmapped" },
      architectures: [],
      unknownSlices: true,
    });
    const known = { name: "arm64e.x1", selector: "16777228,12" };
    expect(codeSignSliceInventory([duplicate, first], 20)).toEqual({
      selected: { status: "selected", architecture: known },
      architectures: [known],
      unknownSlices: true,
    });
  });
  it("deduplicates architecture names from Mach-O universal format strings", () => {
    expect(
      reportedCodeSignArchitectures(
        "Mach-O universal (x86_64 arm64 x86_64)",
        fallback,
      ),
    ).toEqual({
      described: null,
      architectures: [
        { name: "x86_64", selector: "x86_64" },
        { name: "arm64", selector: "arm64" },
      ],
    });
  });

  it("maps x86 to i386 for thin Mach-O targets without thin format prefix", () => {
    expect(reportedCodeSignArchitectures(null, fallback)).toEqual({
      described: null,
      architectures: [
        { name: "arm64", selector: "arm64" },
        { name: "i386", selector: "i386" },
      ],
    });
  });

  it.each([
    ["Mach-O thin (arm64)", "arm64"],
    ["Mach-O thin (arm64", null],
  ] as const)(
    "reports the described name without extra slice reads for %s",
    (format, described) => {
      expect(reportedCodeSignArchitectures(format, fallback)).toEqual({
        described,
        architectures: [],
      });
    },
  );
});
