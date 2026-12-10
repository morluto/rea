import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { ghidraArmUnsupportedReason } from "./GhidraArmProfile.js";
import { ghidraLoongArchUnsupportedReason } from "./GhidraLoongArchProfile.js";
import { ghidraMipsUnsupportedReason } from "./GhidraMipsProfile.js";
import { ghidraPowerPcUnsupportedReason } from "./GhidraPowerPcProfile.js";
import {
  ghidraPspUnsupportedReason,
  isGhidraPspTarget,
} from "./GhidraPspProfile.js";
import { ghidraRiscvUnsupportedReason } from "./GhidraRiscvProfile.js";
import { ghidraXtensaUnsupportedReason } from "./GhidraXtensaProfile.js";

/**
 * Why Ghidra refuses the target's processor declarations, or null. Each
 * architecture's profile owns its rules; this only selects the profile.
 */
export const ghidraProcessorUnsupportedReason = (
  target: BinaryTarget,
): string | null => {
  if (target.kind !== "executable") return null;
  // DOL admission establishes its processor from the caller-selected format; the ELF PowerPC gate does not apply.
  if (target.format === "gamecube-dol") return null;
  switch (target.architecture) {
    case "arm":
      return ghidraArmUnsupportedReason(target);
    case "loongarch":
      return ghidraLoongArchUnsupportedReason(target);
    case "powerpc":
      return ghidraPowerPcUnsupportedReason(target);
    case "riscv":
      return ghidraRiscvUnsupportedReason(target);
    case "xtensa":
      return ghidraXtensaUnsupportedReason(target);
    case "mips":
      // PSP has its own verified interpretation; generic MIPS rules remain unchanged.
      return target.format === "elf" && isGhidraPspTarget(target)
        ? ghidraPspUnsupportedReason(target.mips)
        : ghidraMipsUnsupportedReason(target);
    default:
      return null;
  }
};
