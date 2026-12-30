const words = (...values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};

export const spirvInstruction = (
  opcode: number,
  operands: number[],
  name?: string,
  interfaces: number[] = [],
): Buffer => {
  const text = Buffer.from(name === undefined ? "" : name + "\0");
  const padded = Buffer.alloc(Math.ceil(text.length / 4) * 4);
  text.copy(padded);
  const count = 1 + operands.length + padded.length / 4 + interfaces.length;
  return Buffer.concat([
    words(count * 65536 + opcode, ...operands),
    padded,
    words(...interfaces),
  ]);
};

export const spirvFixture = (
  order: "little" | "big" = "little",
  instructions: Buffer[] = [
    spirvInstruction(17, [1]),
    spirvInstruction(17, [0xf000]),
    spirvInstruction(10, [], "SPV_KHR_storage_buffer_storage_class"),
    spirvInstruction(14, [0, 1]),
    spirvInstruction(15, [4, 7], "main", [12, 13]),
    spirvInstruction(15, [0xf001, 9], "entry-\u03bb"),
  ],
) => {
  const bytes = Buffer.concat([
    words(0x07230203, 0x10500, 0x8000b, 12980, 0),
    ...instructions,
  ]);
  return order === "little" ? bytes : bytes.swap32();
};
