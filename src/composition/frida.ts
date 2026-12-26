import type { FridaInstrumentationPort } from "../ports/frida/FridaInstrumentationPort.js";
import {
  FridaInstrumentationManager,
  type FridaInstrumentationManagerOptions,
} from "../frida/FridaInstrumentationManager.js";

export const createFridaInstrumentationProvider = (
  options: FridaInstrumentationManagerOptions = {},
): FridaInstrumentationPort => new FridaInstrumentationManager(options);
