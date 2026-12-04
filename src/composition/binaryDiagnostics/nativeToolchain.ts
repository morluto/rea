import { NativeToolchainService } from "../../application/binaryDiagnostics/NativeToolchainService.js";
import { NativeToolchainProvider } from "../../native/toolchain/NativeToolchainProvider.js";

/** Portable native toolchain marker search with no engine or compiler. */
export const createNativeToolchainService = (): NativeToolchainService =>
  new NativeToolchainService(new NativeToolchainProvider());
