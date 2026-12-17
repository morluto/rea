import { NativeExportsService } from "../../application/binaryDiagnostics/NativeExportsService.js";
import { NativeExportsProvider } from "../../native/exports/NativeExportsProvider.js";

export const createNativeExportsService = (): NativeExportsService =>
  new NativeExportsService(new NativeExportsProvider());
