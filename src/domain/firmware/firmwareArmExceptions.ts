import type { ArchitectureVariant } from "../architectureVariant.js";

const ARMV6M_SYSTEM_EXCEPTIONS: Readonly<Record<number, string>> = {
  1: "Reset",
  2: "NMI",
  3: "HardFault",
  11: "SVCall",
  14: "PendSV",
  15: "SysTick",
};

const ARMV7M_SYSTEM_EXCEPTIONS: Readonly<Record<number, string>> = {
  ...ARMV6M_SYSTEM_EXCEPTIONS,
  4: "MemManage",
  5: "BusFault",
  6: "UsageFault",
  12: "DebugMonitor",
};

const ARMV8M_MAINLINE_SYSTEM_EXCEPTIONS: Readonly<Record<number, string>> = {
  ...ARMV7M_SYSTEM_EXCEPTIONS,
  7: "SecureFault",
};

export const ARM_SYSTEM_EXCEPTIONS: Readonly<
  Record<ArchitectureVariant, Readonly<Record<number, string>>>
> = {
  "armv6-m": ARMV6M_SYSTEM_EXCEPTIONS,
  "armv7-m": ARMV7M_SYSTEM_EXCEPTIONS,
  "armv7e-m": ARMV7M_SYSTEM_EXCEPTIONS,
  "armv8-m.base": ARMV6M_SYSTEM_EXCEPTIONS,
  "armv8-m.main": ARMV8M_MAINLINE_SYSTEM_EXCEPTIONS,
  "armv8.1-m.main": ARMV8M_MAINLINE_SYSTEM_EXCEPTIONS,
};

export const ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES = 128;

export const ARM_MIN_VTOR_ALIGNMENT_BYTES: Readonly<
  Record<ArchitectureVariant, number | null>
> = {
  "armv6-m": null,
  "armv7-m": ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
  "armv7e-m": ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
  "armv8-m.base": ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
  "armv8-m.main": ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
  "armv8.1-m.main": ARM_M_PROFILE_TABLE_ALIGNMENT_BYTES,
};
