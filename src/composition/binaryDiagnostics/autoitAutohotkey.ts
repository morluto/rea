import { AutoitAutohotkeyService } from "../../application/binaryDiagnostics/AutoitAutohotkeyService.js";
import { AutoitAutohotkeyProvider } from "../../native/compiledScript/AutoitAutohotkeyProvider.js";

/** Portable compiled AutoIt and AutoHotkey payload reader with no engine. */
export const createAutoitAutohotkeyService = (): AutoitAutohotkeyService =>
  new AutoitAutohotkeyService(new AutoitAutohotkeyProvider());
