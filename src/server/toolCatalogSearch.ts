import { toolPackForFamily } from "../contracts/mcpToolPacks.js";
import type { ToolFamilyId } from "../contracts/toolFamilyIds.js";
import { compareUtf16Strings } from "../domain/canonicalOrdering.js";

export interface AdvertisedToolDescriptor {
  readonly name: string;
  readonly description?: string | undefined;
}

export interface AdvertisedToolCatalog {
  readonly tools: readonly AdvertisedToolDescriptor[];
  readonly discoveryAvailable: boolean;
  readonly unloadedTools?: ReadonlySet<string>;
  readonly excludedFamily?: ToolFamilyId;
}

export interface SearchableCatalogTool {
  readonly name: string;
  readonly search: string;
  readonly descriptionLead: string;
}

const MAX_UNKNOWN_TOOL_NAME_LENGTH = 128;
const DEFAULT_MAX_SUGGESTIONS = 5;

export const createSearchableCatalogTool = (
  name: string,
  description: string | undefined,
): SearchableCatalogTool => {
  const descriptionLead = (description ?? "").trimStart().toLowerCase();
  return {
    name,
    search:
      `${name} ${name.replaceAll("_", " ")} ${descriptionLead}`.toLowerCase(),
    descriptionLead,
  };
};

export const rankCatalogToolMatches = (
  tools: Iterable<SearchableCatalogTool>,
  words: readonly string[],
  mode: "all" | "any",
  preferDescriptionLead = false,
): readonly string[] => {
  const ranked: {
    readonly name: string;
    readonly matchedWords: number;
    readonly nameScore: number;
    readonly leadMatch: number;
  }[] = [];
  for (const tool of tools) {
    let matchedWords = 0;
    for (let i = 0; i < words.length; i += 1) {
      if (tool.search.includes(words[i]!)) matchedWords += 1;
    }
    if (mode === "all") {
      if (matchedWords !== words.length) continue;
    } else if (matchedWords === 0) {
      continue;
    }
    let nameScore = 0;
    for (let i = 0; i < words.length; i += 1) {
      if (tool.name.includes(words[i]!)) nameScore += 1;
    }
    const leadMatch =
      preferDescriptionLead &&
      nameScore === 0 &&
      words.some((word) => tool.descriptionLead.startsWith(word))
        ? 1
        : 0;
    ranked.push({ name: tool.name, matchedWords, nameScore, leadMatch });
  }
  ranked.sort(
    (left, right) =>
      right.matchedWords - left.matchedWords ||
      right.nameScore - left.nameScore ||
      right.leadMatch - left.leadMatch ||
      compareUtf16Strings(left.name, right.name),
  );
  return ranked.map((entry) => entry.name);
};

export const suggestAdvertisedTools = (
  requested: string,
  candidates: readonly AdvertisedToolDescriptor[],
  limit = DEFAULT_MAX_SUGGESTIONS,
): readonly string[] => {
  if (limit <= 0) return [];
  const trimmed = requested.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_UNKNOWN_TOOL_NAME_LENGTH)
    return [];
  const words = [
    ...new Set(
      trimmed
        .toLowerCase()
        .split(/[\s_-]+/u)
        .filter(Boolean),
    ),
  ];
  if (words.length === 0) return [];

  const seen = new Set<string>();
  const searchable: SearchableCatalogTool[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.name)) continue;
    seen.add(candidate.name);
    searchable.push(
      createSearchableCatalogTool(candidate.name, candidate.description),
    );
  }

  const allMatches = rankCatalogToolMatches(searchable, words, "all", true);
  if (allMatches.length > 0) return allMatches.slice(0, limit);
  if (words.length <= 1) return [];
  return rankCatalogToolMatches(searchable, words, "any", true).slice(0, limit);
};

export const formatDisabledMcpToolMessage = (
  requested: string,
  catalog: AdvertisedToolCatalog,
): string | undefined => {
  if (catalog.unloadedTools?.has(requested) === true)
    return formatUnloadedMcpToolMessage(requested);
  const family = catalog.excludedFamily;
  if (family === undefined) return undefined;
  return `Tool ${requested} disabled. This connection excludes the ${family} family. Ask the user before changing the tool selection. Add ${family} to their existing --tool-families list, or replace the selection with npx rea-agents@latest setup --client <id> --tool-pack ${toolPackForFamily(family)}. Save needed Evidence and restart the client.`;
};

const formatUnloadedMcpToolMessage = (requested: string): string =>
  `MCP tool ${requested} is in scope but not loaded on this connection. Call discover_tools with names: [${JSON.stringify(requested)}] to load it and read its input schema, then call it again.`;

export const formatUnknownMcpToolMessage = (
  requested: string,
  catalog: AdvertisedToolCatalog,
): string => {
  const suggestions = suggestAdvertisedTools(requested, catalog.tools);
  const suggestionClause =
    suggestions.length > 0
      ? `Closest advertised tool${suggestions.length === 1 ? "" : "s"}: ${suggestions.join(", ")}. `
      : "";
  const guidance = catalog.discoveryAvailable
    ? suggestionClause === ""
      ? "Call discover_tools to find and load an in-scope tool, then retry"
      : "Select an advertised tool or call discover_tools to find and load other in-scope tools, then retry"
    : suggestionClause === ""
      ? "Call tools/list, select an advertised tool, and retry"
      : "Select an advertised tool or call tools/list, and retry";

  return `The requested MCP tool is not advertised by this REA server. ${suggestionClause}${guidance}; do not repeat the unknown tool name.`;
};
