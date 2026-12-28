import type { SwfSignature } from "./formatMetadata/swfMetadata.js";

const SWF_SIGNATURE_BYTES = 3;

const signatureForLead = (
  lead: number | undefined,
): SwfSignature | undefined => {
  switch (lead) {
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

export const swfSignature = (bytes: Uint8Array): SwfSignature | undefined => {
  if (bytes[1] !== 0x57 || bytes[2] !== 0x53) return undefined;
  return signatureForLead(bytes[0]);
};

export const truncatedSwfSignature = (
  bytes: Uint8Array,
  fileSize = bytes.length,
): SwfSignature | undefined => {
  if (
    bytes.length !== fileSize ||
    fileSize < 1 ||
    fileSize >= SWF_SIGNATURE_BYTES ||
    (fileSize === 2 && bytes[1] !== 0x57)
  )
    return undefined;
  return signatureForLead(bytes[0]);
};
