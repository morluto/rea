import { readEvidence } from "../../../src/domain/evidenceValidation.js";
import { expectResultValue } from "../expectResultValue.js";

export const expectCliEvidence = (output: unknown) =>
  expectResultValue(readEvidence(output));
