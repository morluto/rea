import { describe, expect, it } from "vitest";

import { architectureForElfMachine } from "./elfImage.js";

describe("ELF machine architecture naming", () => {
  it.each([
    [3, "386"],
    [62, "amd64"],
    [20, "ppc"],
    [21, "ppc64"],
    [22, "s390"],
    [40, "arm"],
    [94, "xtensa"],
    [164, "hexagon"],
    [183, "arm64"],
    [243, "riscv"],
    [258, "loongarch"],
    [9999, "elf-machine-9999"],
  ])("names machine %i as %s", (machine, architecture) => {
    expect(architectureForElfMachine(machine)).toBe(architecture);
  });
});
