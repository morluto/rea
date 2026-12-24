export const EF_MIPS_NOREORDER = 0x00000001;
export const EF_MIPS_PIC = 0x00000002;
export const EF_MIPS_CPIC = 0x00000004;
export const EF_MIPS_ABI2 = 0x00000020;
export const EF_MIPS_ABI_ON32 = 0x00000040;
export const EF_MIPS_32BITMODE = 0x00000100;
export const EF_MIPS_FP64 = 0x00000200;
export const EF_MIPS_NAN2008 = 0x00000400;
export const EF_MIPS_LOW_OPTIONS = 0x00000fff;

export const EF_MIPS_ABI = 0x0000f000;
export const EF_MIPS_ABI_O32 = 0x00001000;

export const EF_MIPS_MACH = 0x00ff0000;

export const EF_MIPS_ARCH_ASE = 0x0f000000;
export const EF_MIPS_ARCH_ASE_M16 = 0x04000000;

export const EF_MIPS_ARCH = 0xf0000000;
export const EF_MIPS_ARCH_1 = 0x00000000;
export const EF_MIPS_ARCH_32 = 0x50000000;
export const EF_MIPS_ARCH_32R2 = 0x70000000;

export const AFL_ASE_MIPS16 = 0x00000400;

export const EF_MIPS_ARCH_64 = 0x60000000;
export const EF_MIPS_ARCH_64R2 = 0x80000000;
export const EF_MIPS_MACH_OCTEON2 = 0x008d0000;

export const mipsIsaField = (flags: number): number =>
  (flags & EF_MIPS_ARCH) >>> 0;
