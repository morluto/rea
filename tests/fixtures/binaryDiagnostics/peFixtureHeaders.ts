export interface PeFixtureLayout {
  readonly sectionRva: number;
  readonly sectionOffset: number;
  readonly headerBytes: number;
  /** Written only when supplied; the default fixtures leave both fields zero. */
  readonly sectionAlignment?: number | undefined;
  readonly fileAlignment?: number | undefined;
}

/** Write the common headers for a synthetic PE with one initialized-data section. */
export const writePeFixtureHeaders = (
  bytes: Buffer,
  wide: boolean,
  sectionName: string,
  sectionBytes: number,
  layout: PeFixtureLayout,
) => {
  const { sectionAlignment, fileAlignment } = layout;
  bytes.write("MZ", 0, "ascii");
  bytes.writeUInt32LE(128, 60);
  bytes.write("PE\0\0", 128, "ascii");
  bytes.writeUInt16LE(wide ? 0x8664 : 0x14c, 132);
  bytes.writeUInt16LE(1, 134);
  const optional = 152;
  const directories = optional + (wide ? 112 : 96);
  const section = directories + 16 * 8;
  bytes.writeUInt16LE(section - optional, 148);
  bytes.writeUInt16LE(wide ? 0x20b : 0x10b, optional);
  if (wide) bytes.writeBigUInt64LE(0x180000000n, optional + 24);
  else bytes.writeUInt32LE(0x10000000, optional + 28);
  bytes.writeUInt32LE(16, directories - 4);
  bytes.writeUInt32LE(layout.headerBytes, optional + 60);
  if (sectionAlignment !== undefined)
    bytes.writeUInt32LE(sectionAlignment, optional + 32);
  if (fileAlignment !== undefined)
    bytes.writeUInt32LE(fileAlignment, optional + 36);
  bytes.write(sectionName, section, "ascii");
  bytes.writeUInt32LE(sectionBytes, section + 8);
  bytes.writeUInt32LE(layout.sectionRva, section + 12);
  bytes.writeUInt32LE(sectionBytes, section + 16);
  bytes.writeUInt32LE(layout.sectionOffset, section + 20);
  bytes.writeUInt32LE(0x40000040, section + 36);
  return { directories, section };
};
