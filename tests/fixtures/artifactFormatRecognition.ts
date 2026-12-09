import { recognizeArtifactFormat } from "../../src/domain/artifactFormatRecognition.js";

export const recognitionInput = (bytes: Buffer) => ({
  prefix: bytes.subarray(0, 4096),
  fileSize: bytes.length,
});

/** Run recognition with the complete fixture and no inferred ESP flash layout. */
export const recognizeFullBuffer = (bytes: Buffer) =>
  recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
    espFlashLayout: false,
  });
