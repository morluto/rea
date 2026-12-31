import { expect, it } from "vitest";
import { expectResultValue } from "../../tests/support/expectResultValue.js";
import {
  openBinaryInputSchema,
  openBinaryLoadSelection,
} from "../contracts/sessionLifecycleInputs.js";
import type { BinaryTarget } from "./binaryTargetTypes.js";
import { intelHexRecord } from "./firmware/hexRecords.fixture.js";
import { createHexRecordDecoder } from "./firmware/hexRecords.js";
import { planIntelHexProgram } from "./firmware/intelHexProgram.js";
import { providerAlternativeRemediation } from "./providerAlternativeRecovery.js";
import { parseIntelHexProgramSelection } from "./rawBinary.js";
import { admittedRawLoad, vectorTableWords } from "./rawBinary.fixture.js";
import { targetSelectionInputs } from "./targetSelectionInputs.js";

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

it("reopens a HEX program from its chosen table and reads Reset again", () => {
  const bytes = Buffer.from(
    [
      intelHexRecord(4, 0, [8, 0]),
      intelHexRecord(0, 0xa80, [0, 2, 0, 32, 0x91, 0x0a, 0, 8]),
      intelHexRecord(0, 0xa90, [0x70, 0x47]),
      intelHexRecord(1, 0),
      "",
    ].join("\n"),
  );
  const decoder = expectResultValue(
    createHexRecordDecoder("intel-hex", bytes.length),
  );
  expectResultValue(decoder.write(bytes));
  const image = expectResultValue(decoder.finish());
  const program = expectResultValue(
    planIntelHexProgram(image, {
      variant: "armv7-m",
      vectorAddress: 0x0800_0a80,
    }),
  );
  const target = {
    path: "/selected/firmware.hex",
    sha256: "a".repeat(64),
    kind: "executable",
    format: "intel-hex-program",
    architecture: "arm",
    availableArchitectures: ["arm"],
    bits: 32,
    byteOrder: "little",
    intelHex: program,
    packedSha256: "b".repeat(64),
  } satisfies BinaryTarget;
  const selection = targetSelectionInputs(target);
  expect(selection).toEqual({
    format: "intel-hex-program",
    architecture: "arm",
    architecture_variant: "armv7-m",
    vector_table_address: "0x8000a80",
  });
  expect(
    providerAlternativeRemediation({
      operation: "search_bytes",
      providerId: "ghidra",
      targetPath: target.path,
      selection,
    }),
  ).toContain(
    'format "intel-hex-program" and architecture "arm" and architecture_variant "armv7-m" and vector_table_address "0x8000a80"',
  );
  const request = openBinaryInputSchema.parse({
    path: target.path,
    provider_id: "ghidra",
    ...selection,
  });
  const reopened = expectResultValue(
    parseIntelHexProgramSelection(openBinaryLoadSelection(request)),
  );
  expect(expectResultValue(planIntelHexProgram(image, reopened))).toEqual(
    program,
  );
});
