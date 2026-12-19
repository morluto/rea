export interface PsxExeFixtureOptions {
  readonly textSize?: number;
  readonly textBytes?: number;
  readonly marker?: string;
  readonly stackBase?: number;
}

export const psxExe = (options: PsxExeFixtureOptions = {}): Buffer => {
  const textBytes = options.textBytes ?? 0x1000;
  const exe = Buffer.alloc(0x800 + textBytes);
  exe.write("PS-X EXE", 0x00, "latin1");
  exe.writeUInt32LE(0x8001_0080, 0x10);
  exe.writeUInt32LE(0x8003_8000, 0x14);
  exe.writeUInt32LE(0x8001_0000, 0x18);
  exe.writeUInt32LE(options.textSize ?? textBytes, 0x1c);
  exe.writeUInt32LE(0x8002_0000, 0x20);
  exe.writeUInt32LE(0x0000_0100, 0x24);
  exe.writeUInt32LE(0x8003_0000, 0x28); // BSS address
  exe.writeUInt32LE(0x0000_0200, 0x2c); // BSS size
  exe.writeUInt32LE(options.stackBase ?? 0x801f_ff00, 0x30);
  exe.writeUInt32LE(0x0000_00f0, 0x34);
  exe.write(
    options.marker ?? "Sony Computer Entertainment Inc. for North America area",
    0x4c,
    "latin1",
  );
  for (let offset = 0x800; offset < exe.length; offset++)
    exe[offset] = offset & 0xff;
  return exe;
};
