import { invariantViolation } from "../domain/internalInvariant.js";

export const streamChunkToBuffer = (value: unknown): Buffer => {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value);
  throw invariantViolation("Readable stream emitted a non-byte chunk");
};
