import { err, ok, type Result } from "./result.js";

export type Asn1OidError =
  | { readonly kind: "empty" | "truncated" | "non-minimal" }
  | { readonly kind: "byte-limit" | "arc-limit"; readonly limit: number };

export const decodeAsn1Oid = (
  content: Uint8Array,
  limits: { readonly bytes: number; readonly arcBytes: number },
): Result<string, Asn1OidError> => {
  if (content.length === 0) return err({ kind: "empty" });
  if (content.length > limits.bytes)
    return err({ kind: "byte-limit", limit: limits.bytes });
  const arcs: bigint[] = [];
  let value = 0n;
  let arcBytes = 0;
  for (const byte of content) {
    arcBytes += 1;
    if (arcBytes > limits.arcBytes)
      return err({ kind: "arc-limit", limit: limits.arcBytes });
    if (arcBytes === 1 && byte === 0x80) return err({ kind: "non-minimal" });
    value = (value << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) !== 0) continue;
    if (arcs.length === 0) {
      const first = value < 80n ? value / 40n : 2n;
      arcs.push(first, value - first * 40n);
    } else arcs.push(value);
    value = 0n;
    arcBytes = 0;
  }
  return arcBytes === 0 ? ok(arcs.join(".")) : err({ kind: "truncated" });
};
