import { expect, it } from "vitest";
import {
  openBinaryInputSchema,
  openBinaryLoadSelection,
} from "../contracts/sessionLifecycleInputs.js";
import type { BinaryTarget } from "./binaryTargetTypes.js";
import {
  admittedRawLoad,
  providerLanguageRawTarget,
  vectorTableWords,
} from "./rawBinary.fixture.js";
import { targetSelectionInputs } from "./targetSelectionInputs.js";

it("reopens the selected Ghidra language at its original base and entry without a family", () => {
  const target = providerLanguageRawTarget(
    {
      provider: "ghidra",
      languageId: "SuperH4:LE:32:default",
      compilerSpecId: "default",
    },
    { baseAddress: "0x8c000000", entryPoint: "0x8c000010" },
  );
  const proposed = targetSelectionInputs(target);
  expect(proposed).not.toHaveProperty("architecture");
  const request = openBinaryInputSchema.parse({
    path: target.path,
    provider_id: "ghidra",
    ...proposed,
  });
  const reopened = openBinaryLoadSelection(request);
  expect(
    admittedRawLoad({
      ...reopened,
      architecture: reopened.architecture,
      entryPoint: reopened.entryPoint,
      fileBytes: 32,
    }),
  ).toEqual(target.rawLoad);
});

it.each([
  {
    name: "vector-derived M-profile entry",
    architecture: "arm" as const,
    selection: {
      architecture: "arm",
      architectureVariant: "armv7-m",
      baseAddress: "0x8000000",
      vectorTableAddress: "0x8000000",
      entryPoint: undefined,
      fileBytes: 64,
    },
    words: vectorTableWords(0x20001000, 0x8000021),
  },
  {
    name: "M-profile fragment whose base equals its explicit entry",
    architecture: "arm" as const,
    selection: {
      architecture: "arm",
      architectureVariant: "armv7-m",
      baseAddress: "0x8000000",
      entryPoint: "0x8000000",
      fileBytes: 64,
    },
    words: undefined,
  },
  {
    name: "legacy raw entry",
    architecture: "6502" as const,
    selection: {
      architecture: "6502",
      entryPoint: "0x8000",
      fileBytes: 64,
    },
    words: undefined,
  },
])(
  "reopens the same admitted load for $name",
  ({ architecture, selection, words }) => {
    const rawLoad = admittedRawLoad(selection, words);
    const target = {
      path: "/selected/firmware.bin",
      sha256: "a".repeat(64),
      kind: "executable",
      format: "raw-binary",
      architecture,
      availableArchitectures: [architecture],
      rawLoad,
    } as BinaryTarget;
    const proposed = targetSelectionInputs(target);
    const request = openBinaryInputSchema.parse({
      path: target.path,
      provider_id: "ghidra",
      ...proposed,
    });
    const reopened = openBinaryLoadSelection(request);
    expect(
      admittedRawLoad(
        {
          ...reopened,
          architecture: reopened.architecture,
          entryPoint: reopened.entryPoint,
          fileBytes: selection.fileBytes,
        },
        words,
      ),
    ).toEqual(rawLoad);
    if (rawLoad.entrySource.kind === "vector-table") {
      expect(proposed).not.toHaveProperty("entry_point");
      expect(proposed.vector_table_address).toBe(rawLoad.entrySource.address);
    }
    if (rawLoad.architectureVariant !== undefined)
      expect(proposed.base_address).toBe(rawLoad.baseAddress);
    else expect(proposed).not.toHaveProperty("base_address");
  },
);
