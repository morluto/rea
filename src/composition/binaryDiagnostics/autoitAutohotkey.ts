import { AutoitAutohotkeyService } from "../../application/binaryDiagnostics/AutoitAutohotkeyService.js";
import { AutoitAutohotkeyProvider } from "../../native/compiledScript/AutoitAutohotkeyProvider.js";

export const createAutoitAutohotkeyService = (): AutoitAutohotkeyService =>
  new AutoitAutohotkeyService(new AutoitAutohotkeyProvider());
