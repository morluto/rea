import { WindowsShortcutService } from "../../application/binaryDiagnostics/WindowsShortcutService.js";
import { WindowsShortcutProvider } from "../../native/windows/WindowsShortcutProvider.js";

export const createWindowsShortcutService = (): WindowsShortcutService =>
  new WindowsShortcutService(new WindowsShortcutProvider());
