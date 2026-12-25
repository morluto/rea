export const TOOL_FAMILY_IDS = [
  "direct",
  "enhanced",
  "native",
  "artifact",
  "managed",
  "firmware",
  "harmony",
  "uefi",
  "android",
  "pcap",
  "flutter",
  "frida",
  "apktool",
  "jvm",
  "jeb",
  "adb",
  "browser",
  "electron",
  "javascript-runtime",
  "application",
  "session",
] as const;

export type ToolFamilyId = (typeof TOOL_FAMILY_IDS)[number];

export const isToolFamilyId = (value: string): value is ToolFamilyId =>
  (TOOL_FAMILY_IDS as readonly string[]).includes(value);

export const toolFamilyScope = (
  families: readonly ToolFamilyId[] | undefined,
): ReadonlySet<ToolFamilyId> | undefined => {
  if (families === undefined) return undefined;
  const selected = new Set(families);
  return TOOL_FAMILY_IDS.every((id) => selected.has(id)) ? undefined : selected;
};

export const isToolFamilyAdvertised = (
  selection: ReadonlySet<string> | undefined,
  family: ToolFamilyId | undefined,
): boolean =>
  selection === undefined || (family !== undefined && selection.has(family));

export const registerToolFamilies = (registrars: {
  readonly [Id in ToolFamilyId]: () => void;
}): void => {
  for (const id of TOOL_FAMILY_IDS) registrars[id]();
};
