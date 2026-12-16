/** Literal AEABI scope bytes; lengths include the scope tag and size word. */
const FILE_SCOPE = Buffer.from([1, 9, 0, 0, 0, 6, 10, 7, 65]);

export const armAttributeScopeCases = [
  { name: "file only", valid: true, tail: [] },
  {
    name: "section and symbol indices",
    valid: true,
    tail: [
      2, 10, 0, 0, 0, 0x81, 1, 0, 6, 10, 3, 10, 0, 0, 0, 0x81, 1, 0, 6, 10,
    ],
  },
  { name: "illegal scope", valid: false, tail: [4, 5, 0, 0, 0] },
  {
    name: "unterminated section indices",
    valid: false,
    tail: [2, 7, 0, 0, 0, 0x81, 1],
  },
  {
    name: "unterminated symbol indices",
    valid: false,
    tail: [3, 6, 0, 0, 0, 1],
  },
  {
    name: "short multi-byte scope header",
    valid: false,
    tail: [0x81, 0, 5, 0, 0, 0],
  },
  { name: "oversized scope", valid: false, tail: [1, 99, 0, 0, 0] },
  { name: "short scope header", valid: false, tail: [1, 5, 0] },
] as const;

export const armAttributeScopes = (tail: readonly number[]): Buffer => {
  const payload = Buffer.concat([
    Buffer.from("aeabi\0", "latin1"),
    FILE_SCOPE,
    Buffer.from(tail),
  ]);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(4 + payload.length);
  return Buffer.concat([Buffer.from("A"), size, payload]);
};
