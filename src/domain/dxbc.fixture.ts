import { createHash } from "node:crypto";

const words = (...values: number[]) => {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value, index * 4));
  return bytes;
};
const hash = (algorithm: string, value: string) =>
  createHash(algorithm).update(value).digest();

export const dxbcFixture = () => {
  const sig = words(0, 8);
  const bc = Buffer.concat([
    Buffer.from("4243c0de", "hex"),
    Buffer.from("35140000".repeat(8), "hex"),
  ]);
  const program = Buffer.concat([
    words(0x66, (24 + bc.length) / 4),
    Buffer.from("DXIL"),
    words(0x106, 16, bc.length),
    bc,
  ]);
  const vendor = hash("sha512", "v");
  const parts = [
    ["SFI0", Buffer.alloc(8)],
    ["ISG1", sig],
    ["OSG1", sig],
    ["PSV0", Buffer.concat([words(24), Buffer.alloc(24)])],
    ["RTS0", words(2, 0, 24, 0, 24, 0)],
    ["HASH", Buffer.concat([words(0), hash("md5", "x")])],
    [
      "ILDN",
      Buffer.concat([Buffer.of(0, 0, 8, 0), Buffer.from("a.pdb\0\0\0")]),
    ],
    ["DXIL", program],
    ["PRIV", hash("sha512", "p")],
    ["XVND", Buffer.concat([vendor, vendor])],
  ] as const;
  const offsets: number[] = [];
  let at = 32 + 4 * parts.length;
  const chunks = parts.map(([fourcc, data]) => {
    offsets.push(at);
    at += 8 + data.length;
    return Buffer.concat([Buffer.from(fourcc), words(data.length), data]);
  });
  return Buffer.concat([
    Buffer.from("DXBC"),
    Buffer.alloc(16),
    words(1, at, parts.length, ...offsets),
    ...chunks,
  ]);
};
