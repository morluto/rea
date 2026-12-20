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

const fieldFlags = [
  [0x0001, "public"],
  [0x0002, "private"],
  [0x0004, "protected"],
  [0x0008, "static"],
  [0x0010, "final"],
  [0x0040, "volatile"],
  [0x0080, "transient"],
  [0x1000, "synthetic"],
  [0x4000, "enum"],
] as const;
const methodFlags = [
  [0x0001, "public"],
  [0x0002, "private"],
  [0x0004, "protected"],
  [0x0008, "static"],
  [0x0010, "final"],
  [0x0020, "synchronized"],
  [0x0040, "bridge"],
  [0x0080, "varargs"],
  [0x0100, "native"],
  [0x0400, "abstract"],
  [0x0800, "strict"],
  [0x1000, "synthetic"],
] as const;

export const JVM_MEMBER_FLAGS = {
  fields: fieldFlags,
  methods: methodFlags,
} as const;

export const jvmMemberFlagNames = (
  table: keyof typeof JVM_MEMBER_FLAGS,
  access: number,
  major: number,
) =>
  JVM_MEMBER_FLAGS[table]
    .filter(
      ([bit, name]) =>
        (access & bit) !== 0 &&
        (name !== "strict" || (major >= 46 && major <= 60)),
    )
    .map(([, name]) => name);
