export const JVM_CLASS_FLAGS = [
  [0x0001, "public"],
  [0x0010, "final"],
  [0x0020, "super"],
  [0x0200, "interface"],
  [0x0400, "abstract"],
  [0x1000, "synthetic"],
  [0x2000, "annotation"],
  [0x4000, "enum"],
  [0x8000, "module"],
] as const;
