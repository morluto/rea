import type { NativeReferenceProcessor } from "../domain/native/nativeReferenceMmio.js";

const CORTEX_M_LANGUAGE_ID = /^ARM:(?:LE|BE):32:(?:Cortex|v8-m)$/;
const XTENSA_LANGUAGE_ID = /^Xtensa:(?:LE|BE):32:/;
const MIPS_LANGUAGE_ID = /^MIPS:(LE|BE):32:/;
const POWERPC_LANGUAGE_ID = /^PowerPC:BE:32:/;
const RISCV_LANGUAGE_ID = /^RISCV:LE:(32|64):/;
const AARCH64_LANGUAGE_ID = /^AARCH64:(?:LE|BE):64:/;

export const nativeReferenceProcessorForLanguageId = (
  languageId: string,
): NativeReferenceProcessor | undefined => {
  if (CORTEX_M_LANGUAGE_ID.test(languageId)) return "cortex-m";
  if (XTENSA_LANGUAGE_ID.test(languageId)) return "xtensa";
  const mips = MIPS_LANGUAGE_ID.exec(languageId);
  if (mips !== null) return mips[1] === "LE" ? "mips32le" : "mips32be";
  if (POWERPC_LANGUAGE_ID.test(languageId)) return "ppc32be";
  const riscv = RISCV_LANGUAGE_ID.exec(languageId);
  if (riscv !== null) return riscv[1] === "32" ? "riscv32" : "riscv64";
  if (AARCH64_LANGUAGE_ID.test(languageId)) return "arm64";
  return undefined;
};
