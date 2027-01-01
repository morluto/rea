import type { Evidence } from "../../domain/evidence.js";
import { jsonByteLength, jsonParts } from "../../domain/jsonSerialization.js";

export const evidenceFileBytes = (
  evidence: Evidence,
  admit?: (bytes: number) => void,
): Buffer => {
  const size = jsonByteLength(evidence) + 1;
  admit?.(size);
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  for (const part of jsonParts(evidence)) offset += bytes.write(part, offset);
  if (offset !== bytes.length - 1)
    throw new Error("Evidence serialized to a different length than measured");
  bytes[offset] = 0x0a;
  return bytes;
};
