import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ghidraArmUnsupportedReason } from "./GhidraArmProfile.js";
import { ghidraMipsUnsupportedReason } from "./GhidraMipsProfile.js";
import { ghidraPowerPcUnsupportedReason } from "./GhidraPowerPcProfile.js";
import {
  ghidraPspUnsupportedReason,
  isGhidraPspTarget,
} from "./GhidraPspProfile.js";
import { ghidraRiscvUnsupportedReason } from "./GhidraRiscvProfile.js";
import { ghidraXtensaUnsupportedReason } from "./GhidraXtensaProfile.js";

export const ghidraProcessorUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (target.kind !== "executable") return null;
  if (target.format === "gamecube-dol" || target.format === "psx-exe")
    return null;
  switch (target.architecture) {
    case "arm":
      return ghidraArmUnsupportedReason(target);
    case "powerpc":
      return ghidraPowerPcUnsupportedReason(target);
    case "riscv":
      return ghidraRiscvUnsupportedReason(target);
    case "xtensa":
      return ghidraXtensaUnsupportedReason(target);
    case "mips":
      return target.format === "elf" && isGhidraPspTarget(target)
        ? ghidraPspUnsupportedReason(target.mips)
        : ghidraMipsUnsupportedReason(target);
    default:
      return null;
  }
};
