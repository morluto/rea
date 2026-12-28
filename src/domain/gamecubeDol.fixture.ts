import type { BinaryTarget } from "./binaryTargetTypes.js";

export const buildGamecubeDol = (
  options: {
    readonly entryPoint?: number;
    readonly textAddress?: number;
    readonly data?: { readonly address: number; readonly bytes: Buffer };
    readonly bss?: { readonly address: number; readonly size: number };
  } = {},
): Buffer => {
  const textAddress = options.textAddress ?? 0x8000_3100;
  const text = Buffer.from("4e800020".repeat(8), "hex");
  const data = options.data?.bytes ?? Buffer.alloc(0);
  const header = Buffer.alloc(0x100);
  header.writeUInt32BE(0x100, 0x00);
  header.writeUInt32BE(textAddress, 0x48);
  header.writeUInt32BE(text.length, 0x90);
  if (options.data !== undefined) {
    header.writeUInt32BE(0x100 + text.length, 0x1c);
    header.writeUInt32BE(options.data.address, 0x64);
    header.writeUInt32BE(data.length, 0xac);
  }
  if (options.bss !== undefined) {
    header.writeUInt32BE(options.bss.address, 0xd8); // BSS load address
    header.writeUInt32BE(options.bss.size, 0xdc); // BSS size
  }
  header.writeUInt32BE(options.entryPoint ?? textAddress, 0xe0);
  return Buffer.concat([header, text, data]);
};

export const gamecubeDolTargetFixture = (): Extract<
  BinaryTarget,
  { format: "gamecube-dol" }
> => ({
  path: "/tmp/game.dol",
  sha256: "a".repeat(64),
  kind: "executable",
  format: "gamecube-dol",
  architecture: "powerpc",
  availableArchitectures: ["powerpc"],
  byteOrder: "big",
  bits: 32,
  entryPoint: "0x80003100",
  entryPointSource: "dol-header",
  dol: {
    sections: [],
    bss: { address: 0, size: 0 },
    bssOverlaps: [],
    bssGaps: [],
    entryPoint: 0x8000_3100,
  },
});
