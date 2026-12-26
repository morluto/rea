const EVTX_SIGNATURE = Uint8Array.of(
  0x45,
  0x6c,
  0x66,
  0x46,
  0x69,
  0x6c,
  0x65,
  0x00,
);

export const EVTX_FILE_HEADER_BYTES = 128;

const CUT_SIGNATURE_MIN_BYTES = 4;

export const hasEvtxHeader = (bytes: Uint8Array, fileSize: number): boolean => {
  const length = Math.min(fileSize, EVTX_SIGNATURE.length);
  return (
    length >= CUT_SIGNATURE_MIN_BYTES &&
    bytes.length >= length &&
    EVTX_SIGNATURE.subarray(0, length).every(
      (byte, index) => bytes[index] === byte,
    )
  );
};
