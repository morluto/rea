import type { SwfSignature } from "./formatMetadata/swfMetadata.js";

/** A signature identifies a candidate; only the reader validates its framing. */
export const swfSignature = (bytes: Uint8Array): SwfSignature | undefined => {
  if (bytes[1] !== 0x57 || bytes[2] !== 0x53) return undefined;
  switch (bytes[0]) {
    case 0x46:
      return "FWS";
    case 0x43:
      return "CWS";
    case 0x5a:
      return "ZWS";
    default:
      return undefined;
  }
};
