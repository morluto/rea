export const TOOL_FAMILY_IDS = [
  "direct",
  "enhanced",
  "native",
  "artifact",
  "managed",
  "firmware",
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

export const TOOL_SELECTION_IDS = [...TOOL_FAMILY_IDS, "views"] as const;
export type ToolSelectionId = (typeof TOOL_SELECTION_IDS)[number];

export const isToolSelectionId = (value: string): value is ToolSelectionId =>
  (TOOL_SELECTION_IDS as readonly string[]).includes(value);

export const toolSelectionId = (
  name: string,
  family: ToolFamilyId,
): ToolSelectionId =>
  family === "application" && name === "inspect_analysis_view"
    ? "views"
    : family;

export const toolFamilyScope = (
  families: readonly ToolSelectionId[] | undefined,
): ReadonlySet<ToolSelectionId> | undefined => {
  if (families === undefined) return undefined;
  const selected = new Set(families);
  return TOOL_FAMILY_IDS.every((id) => selected.has(id)) ? undefined : selected;
};

export const isToolAdvertised = (
  selection: ReadonlySet<string> | undefined,
  name: string,
  family: ToolFamilyId | undefined,
): boolean =>
  selection === undefined ||
  (family !== undefined &&
    (selection.has(family) || selection.has(toolSelectionId(name, family))));

export const registerToolFamilies = (registrars: {
  readonly [Id in ToolFamilyId]: () => void;
}): void => {
  for (const id of TOOL_FAMILY_IDS) registrars[id]();
};
