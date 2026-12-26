import { WindowsMinidumpService } from "../../application/binaryDiagnostics/WindowsMinidumpService.js";
import { WindowsMinidumpProvider } from "../../native/minidump/WindowsMinidumpProvider.js";

export const createWindowsMinidumpService = (): WindowsMinidumpService =>
  new WindowsMinidumpService(new WindowsMinidumpProvider());
