import { expect, it } from "vitest";
import { psxExe } from "./psxExe.fixture.js";
import { admitPsxExeLoad } from "./psxExeAdmission.js";
import { PSX_EXE_FIELD, parsePsxExe } from "./psxExe.js";

it("carries the declared memory addresses and captured file offset into the PS-X load", () => {
  const source = psxExe();
  expect(admitPsxExeLoad(source, source.length)).toEqual({
    ok: true,
    value: {
      fileBytes: 0x1800,
      text: { address: 0x8001_0000, offset: 0x800, size: 0x1000 },
      bss: { address: 0x8003_0000, size: 0x200 },
      entryPoint: 0x8001_0080,
      globalPointer: 0x8003_8000,
      stackPointer: 0x801f_fff0,
    },
  });
  const unsetStack = psxExe({ stackBase: 0 });
  expect(admitPsxExeLoad(unsetStack, unsetStack.length)).toMatchObject({
    ok: true,
    value: { stackPointer: null },
  });
});

it.each([
  [PSX_EXE_FIELD.initialPc, 0x8001_0082, "entry must be aligned"],
  [PSX_EXE_FIELD.initialPc, 0x8001_1000, "inside the aligned loaded payload"],
  [PSX_EXE_FIELD.textSize, 0, "full nonempty payload"],
  [PSX_EXE_FIELD.textSize, 0x1004, "full nonempty payload"],
  [PSX_EXE_FIELD.textSize, 0x800, "sector padding"],
  [
    PSX_EXE_FIELD.bssAddress,
    0xa001_0040,
    "overlaps the loaded payload through a RAM alias",
  ],
  [
    PSX_EXE_FIELD.bssAddress,
    0x8020_0000,
    "original PlayStation 2 MiB main RAM",
  ],
  [PSX_EXE_FIELD.stackBase, 0xffff_fff0, "stack address exceeds"],
])(
  "limits load field %i independently of static header inspection",
  (offset, value, reason) => {
    const source = psxExe();
    source.writeUInt32LE(value, offset);
    expect(parsePsxExe(source, source.length).metadata.kind).toBe("psx-exe");
    expect(admitPsxExeLoad(source, source.length)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining(reason) },
    });
  },
);

it("keeps the canonical truncated-header extent", () => {
  const truncated = Buffer.from("PS-X EX", "latin1");
  expect(admitPsxExeLoad(truncated, truncated.length)).toMatchObject({
    ok: false,
    error: {
      cause: {
        failure: {
          kind: "truncated",
          offset: 7,
          extent: { availableBytes: 7, requiredBytes: 0x800 },
        },
      },
    },
  });
});
