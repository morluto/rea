export const arMember = (
  name: string,
  body: string,
  size = Buffer.byteLength(body),
): Buffer => {
  const header = [
    name.padEnd(16),
    "0".padEnd(12),
    "10".padEnd(6),
    "20".padEnd(6),
    "100644".padEnd(8),
    String(size).padEnd(10),
    "`\n",
  ].join("");
  const contents = Buffer.from(body);
  return Buffer.concat([
    Buffer.from(header),
    contents,
    contents.length % 2 === 0 ? Buffer.alloc(0) : Buffer.from("\n"),
  ]);
};
