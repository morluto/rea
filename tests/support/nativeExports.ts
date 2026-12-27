import { createNativeExportsService } from "../../src/composition/binaryDiagnostics/nativeExports.js";
import { nativeExportsSchema } from "../../src/domain/native/nativeExports.js";
import { closedAfterTest } from "./closedAfterTest.js";

export const inspectNativeExports = (path: string) =>
  closedAfterTest(createNativeExportsService()).inspect({ path });

export const readNativeExports = async (path: string) => {
  const result = await inspectNativeExports(path);
  if (!result.ok) throw result.error;
  return nativeExportsSchema.parse(result.value.normalized_result);
};
