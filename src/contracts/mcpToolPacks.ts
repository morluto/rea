import { TOOL_FAMILY_IDS, type ToolFamilyId } from "./toolFamilyIds.js";

export const MCP_TOOL_PACKS = [
  {
    id: "android",
    label: "Android apps",
    families: ["android", "adb", "apktool", "session"],
  },
  {
    id: "web",
    label: "Web and Electron apps",
    families: ["browser", "electron", "javascript-runtime", "session"],
  },
  { id: "dotnet", label: ".NET programs", families: ["managed", "session"] },
  {
    id: "firmware",
    label: "Firmware and UEFI",
    families: ["firmware", "uefi", "direct", "session"],
  },
  {
    id: "evidence",
    label: "Review saved results",
    families: ["application", "session"],
  },
  {
    id: "files",
    label: "Files and archives",
    families: ["artifact", "session"],
  },
  {
    id: "native",
    label: "Windows, Mac and Linux program files, without deep analysis",
    families: ["native", "session"],
  },
  { id: "all", label: "All current tools", families: TOOL_FAMILY_IDS },
] as const satisfies readonly {
  id: string;
  label: string;
  families: readonly ToolFamilyId[];
}[];

export type McpToolPackId = (typeof MCP_TOOL_PACKS)[number]["id"];

export const toolPackFamilies = (id: McpToolPackId): string => {
  const pack = MCP_TOOL_PACKS.find((candidate) => candidate.id === id);
  if (pack === undefined) throw new Error("Unknown MCP tool pack");
  return pack.families.join(",");
};

export const toolPackForFamilies = (
  required: readonly string[],
): McpToolPackId | undefined => {
  const [match, other] = MCP_TOOL_PACKS.filter(
    ({ id, families }) =>
      id !== "all" &&
      required.every((need) => families.some((member) => member === need)),
  );
  return other === undefined ? match?.id : undefined;
};
