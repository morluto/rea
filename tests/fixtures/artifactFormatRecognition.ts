export const recognitionInput = (bytes: Buffer) => ({
  prefix: bytes.subarray(0, 4096),
  fileSize: bytes.length,
});
