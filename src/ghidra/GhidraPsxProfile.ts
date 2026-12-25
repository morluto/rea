import type { PsxExeLoad } from "../domain/psxExeAdmission.js";

export const GHIDRA_PSX_LANGUAGE = {
  languageId: "MIPS:LE:32:default",
  compilerSpecId: "default",
} as const;

export const ghidraPsxLoadCommitment = (load: PsxExeLoad) => ({
  ...load,
  text: { ...load.text },
  bss: { ...load.bss },
});

export const ghidraPsxScriptArguments = (load: PsxExeLoad): readonly string[] =>
  [
    load.fileBytes,
    load.text.offset,
    load.text.address,
    load.text.size,
    load.entryPoint,
    load.globalPointer,
    load.stackPointer ?? "unset",
    load.bss.address,
    load.bss.size,
  ].map(String);
