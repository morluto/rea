import { WasmComponentService } from "../application/wasm/WasmComponentService.js";
import { WasmComponentProvider } from "../wasm/WasmComponentProvider.js";

export const createWasmComponentService = (): WasmComponentService =>
  new WasmComponentService(new WasmComponentProvider());
