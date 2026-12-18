import { recognizeArtifactFormat } from "../../src/domain/artifactFormatRecognition.js";

export const recognitionInput = (bytes: Buffer) => ({
  prefix: bytes.subarray(0, 4096),
  fileSize: bytes.length,
});

export const recognizeFullBuffer = (bytes: Buffer) =>
  recognizeArtifactFormat({
    prefix: bytes,
    fileSize: bytes.length,
    espFlashLayout: false,
  });
