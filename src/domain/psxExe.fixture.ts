import {
  PSX_EXE_FIELD,
  PSX_EXE_HEADER_BYTES,
  PSX_EXE_MAGIC,
} from "./psxExe.js";

/** Synthetic PS-X EXE images; the text is a counting pattern, not game code. */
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
  const exe = Buffer.alloc(PSX_EXE_HEADER_BYTES + textBytes);
  exe.write(PSX_EXE_MAGIC, 0, "latin1");
  exe.writeUInt32LE(0x8001_0000, PSX_EXE_FIELD.initialPc);
  exe.writeUInt32LE(0x8003_8000, PSX_EXE_FIELD.initialGp);
  exe.writeUInt32LE(0x8001_0000, PSX_EXE_FIELD.textAddress);
  exe.writeUInt32LE(options.textSize ?? textBytes, PSX_EXE_FIELD.textSize);
  exe.writeUInt32LE(0x8001_1000, PSX_EXE_FIELD.bssAddress);
  exe.writeUInt32LE(0x200, PSX_EXE_FIELD.bssSize);
  exe.writeUInt32LE(options.stackBase ?? 0x801f_fff0, PSX_EXE_FIELD.stackBase);
  exe.writeUInt32LE(0, PSX_EXE_FIELD.stackOffset);
  exe.write(
    options.marker ?? "Sony Computer Entertainment Inc. for North America area",
    PSX_EXE_FIELD.regionMarker,
    "latin1",
  );
  for (let offset = PSX_EXE_HEADER_BYTES; offset < exe.length; offset++)
    exe[offset] = offset & 0xff;
  return exe;
};
