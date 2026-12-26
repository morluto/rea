export interface GameMakerDataFixtureOptions {
  readonly displayName?: Buffer;
  readonly displayNamePointer?: number;
  readonly stringCount?: number;
  readonly extraChunks?: readonly (readonly [string, Buffer])[];
}

const chunk = (name: string, data: Buffer): Buffer => {
  const header = Buffer.alloc(8);
  header.write(name, 0, "latin1");
  header.writeUInt32LE(data.length, 4);
  return Buffer.concat([header, data]);
};

export const gameMakerData = (
  options: GameMakerDataFixtureOptions = {},
): Buffer => {
  const general = Buffer.alloc(0x80);
  const stringsAt = 16 + general.length + 8;
  const values = [
    Buffer.from("runner"),
    Buffer.from("Default"),
    Buffer.from("test_game"),
    options.displayName ?? Buffer.from("Test Gäme"),
  ];
  const table = Buffer.alloc(4 + values.length * 4);
  table.writeUInt32LE(options.stringCount ?? values.length, 0);
  const strings: Buffer[] = [table];
  const pointers: number[] = [];
  let at = stringsAt + table.length;
  for (const [index, value] of values.entries()) {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(value.length, 0);
    table.writeUInt32LE(at, 4 + index * 4);
    pointers.push(at + 4);
    strings.push(length, value, Buffer.alloc(1));
    at += 5 + value.length;
  }
  general[0] = 1;
  general[1] = 17;
  general.writeUInt32LE(pointers[0] ?? 0, 0x04);
  general.writeUInt32LE(pointers[1] ?? 0, 0x08);
  general.writeUInt32LE(100_001, 0x0c);
  general.writeUInt32LE(10_000_002, 0x10);
  general.writeUInt32LE(0x1234_5678, 0x14);
  general.fill(0xab, 0x18, 0x28);
  general.writeUInt32LE(pointers[2] ?? 0, 0x28);
  general.writeUInt32LE(2, 0x2c);
  general.writeUInt32LE(3, 0x30);
  general.writeUInt32LE(7, 0x34);
  general.writeUInt32LE(476, 0x38);
  general.writeUInt32LE(640, 0x3c);
  general.writeUInt32LE(480, 0x40);
  general.writeUInt32LE(0x0000_0811, 0x44);
  general.writeUInt32LE(0xdead_beef, 0x48);
  general.fill(0xcd, 0x4c, 0x5c);
  general.writeBigUInt64LE(1_600_000_000n, 0x5c);
  general.writeUInt32LE(options.displayNamePointer ?? pointers[3] ?? 0, 0x64);
  general.writeInt32LE(-1, 0x78);
  const body = Buffer.concat([
    chunk("GEN8", general),
    chunk("STRG", Buffer.concat(strings)),
    chunk("CODE", Buffer.from([1, 2, 3, 4])),
    ...(options.extraChunks ?? []).map(([name, data]) => chunk(name, data)),
  ]);
  return chunk("FORM", body);
};
