/**
 * Synthetic PS-X EXE images; the text is a counting pattern, not game code.
 * Offsets are written out from the nocash PSX specification rather than taken
 * from the parser, and every field holds a distinct non-zero value, so a
 * misplaced read in the parser shows up as a wrong value.
 */
export interface PsxExeFixtureOptions {
  /** Declared text size; defaults to the text bytes written. */
  readonly textSize?: number;
  /** Text bytes actually present after the header. */
  readonly textBytes?: number;
  readonly marker?: string;
  readonly stackBase?: number;
}

export const psxExe = (options: PsxExeFixtureOptions = {}): Buffer => {
  const textBytes = options.textBytes ?? 0x1000;
  const exe = Buffer.alloc(0x800 + textBytes);
  exe.write("PS-X EXE", 0x00, "latin1");
  exe.writeUInt32LE(0x8001_0080, 0x10); // initial PC
  exe.writeUInt32LE(0x8003_8000, 0x14); // initial GP
  exe.writeUInt32LE(0x8001_0000, 0x18); // text address
  exe.writeUInt32LE(options.textSize ?? textBytes, 0x1c); // text size
  exe.writeUInt32LE(0x8002_0000, 0x20); // data address
  exe.writeUInt32LE(0x0000_0100, 0x24); // data size
  exe.writeUInt32LE(0x8003_0000, 0x28); // BSS address
  exe.writeUInt32LE(0x0000_0200, 0x2c); // BSS size
  exe.writeUInt32LE(options.stackBase ?? 0x801f_ff00, 0x30); // stack base
  exe.writeUInt32LE(0x0000_00f0, 0x34); // stack offset
  exe.write(
    options.marker ?? "Sony Computer Entertainment Inc. for North America area",
    0x4c,
    "latin1",
  );
  for (let offset = 0x800; offset < exe.length; offset++)
    exe[offset] = offset & 0xff;
  return exe;
};
