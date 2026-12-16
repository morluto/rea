import { NativeInitializersService } from "../../application/binaryDiagnostics/NativeInitializersService.js";
import { NativeInitializersProvider } from "../../native/initializers/NativeInitializersProvider.js";

export const createNativeInitializersService = (): NativeInitializersService =>
  new NativeInitializersService(new NativeInitializersProvider());
