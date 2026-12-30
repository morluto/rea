import { constants, crc32, deflateSync } from "node:zlib";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import type { Budget } from "./budget.js";

const headerBytes = 13;
const framingBytes = 8 + 3 * 12 + headerBytes;

interface PngAllowance {
  readonly budget: Budget;
  exhausted(bytes: number): Error;
}

const compress = (raw: Buffer, allowance?: PngAllowance) => {
  if (!allowance) return deflateSync(raw);
  const { budget, exhausted } = allowance;
  const available = budget.remaining;
  const maxOutputLength = available - framingBytes;
  if (maxOutputLength < 1) throw exhausted(framingBytes + 1);
  budget.charge(available, () => exhausted(available));
  try {
    const compressed = deflateSync(raw, {
      maxOutputLength,
      chunkSize: Math.max(
        constants.Z_MIN_CHUNK,
        Math.min(constants.Z_DEFAULT_CHUNK, maxOutputLength),
      ),
    });
    budget.refund(maxOutputLength - compressed.byteLength);
    return compressed;
  } catch (cause) {
    budget.refund(available);
    if (systemCodeFromError(cause) === "ERR_BUFFER_TOO_LARGE")
      throw exhausted(available + 1);
    throw cause;
  }
};

export const encodePng = (
  width: number,
  height: number,
  colorType: 0 | 2 | 6,
  raw: Buffer,
  allowance?: PngAllowance,
): Buffer => {
  const compressed = compress(raw, allowance);
  const header = Buffer.alloc(headerBytes);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = colorType;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ...chunk("IHDR", header),
    ...chunk("IDAT", compressed),
    ...chunk("IEND", Buffer.alloc(0)),
  ]);
};

const chunk = (type: string, data: Buffer): Buffer[] => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.byteLength, 0);
  head.write(type, 4, "latin1");
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(data, crc32(head.subarray(4))), 0);
  return [head, data, tail];
};
