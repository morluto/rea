import { invariantViolation } from "../../src/domain/internalInvariant.js";

type BinaryPlistMaterializer =
  typeof import("../../src/domain/apple/binaryPlistMaterializer.js");

export const mockBinaryPlistInvariant = (
  actual: BinaryPlistMaterializer,
  decoder: { readonly broken: boolean },
): BinaryPlistMaterializer => ({
  ...actual,
  decodeBinaryPropertyList: (...args) => {
    if (decoder.broken)
      throw invariantViolation("Binary plist source plan is missing");
    return actual.decodeBinaryPropertyList(...args);
  },
});
