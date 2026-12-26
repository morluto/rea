import { cliCommandFor } from "../contracts/cliCommandNames.js";
import { compareUtf16Strings } from "../domain/canonicalOrdering.js";

export interface AdvertisedToolDescriptor {
  readonly name: string;
  readonly description?: string | undefined;
}

export interface AdvertisedToolCatalog {
  readonly tools: readonly AdvertisedToolDescriptor[];
  readonly discoveryAvailable: boolean;
}

export interface SearchableCatalogTool {
  readonly name: string;
  readonly spellings: readonly string[];
  readonly description: string;
}

const MAX_UNKNOWN_TOOL_NAME_LENGTH = 128;
const DEFAULT_MAX_SUGGESTIONS = 5;

export const createSearchableCatalogTool = (
  name: string,
  description: string | undefined,
): SearchableCatalogTool => {
  const normalized = name.toLowerCase();
  const cli = cliCommandFor(normalized);
  return {
    name,
    spellings: cli === normalized ? [normalized] : [normalized, cli],
    description: (description ?? "").trimStart().toLowerCase(),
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
    readonly exactName: boolean;
    readonly leadMatch: number;
  }[] = [];
  for (const tool of tools) {
    let matchedWords = 0;
    let nameScore = 0;
    for (const word of words) {
      if (tool.spellings.some((spelling) => spelling.includes(word))) {
        nameScore += 1;
        matchedWords += 1;
      } else if (tool.description.includes(word)) {
        matchedWords += 1;
      }
    }
    if (mode === "all" ? matchedWords !== words.length : matchedWords === 0)
      continue;
    const exactName = words.length === 1 && tool.spellings.includes(words[0]!);
    const leadMatch =
      preferDescriptionLead &&
      nameScore === 0 &&
      words.some((word) => tool.description.startsWith(word))
        ? 1
        : 0;
    ranked.push({
      name: tool.name,
      matchedWords,
      nameScore,
      exactName,
      leadMatch,
    });
  }
  ranked.sort(
    (left, right) =>
      right.matchedWords - left.matchedWords ||
      Number(right.exactName) - Number(left.exactName) ||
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
  const normalized = trimmed.toLowerCase();
  const words = [...new Set(normalized.split(/[\s_-]+/u).filter(Boolean))];
  if (words.length === 0) return [];

  const seen = new Set<string>();
  const searchable: SearchableCatalogTool[] = [];
  const exact: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.name)) continue;
    seen.add(candidate.name);
    const tool = createSearchableCatalogTool(
      candidate.name,
      candidate.description,
    );
    if (tool.spellings.includes(normalized)) exact.push(tool.name);
    searchable.push(tool);
  }
  if (exact.length > 0) return exact.sort(compareUtf16Strings).slice(0, limit);

  const allMatches = rankCatalogToolMatches(searchable, words, "all", true);
  if (allMatches.length > 0) return allMatches.slice(0, limit);
  if (words.length <= 1) return [];
  return rankCatalogToolMatches(searchable, words, "any", true).slice(0, limit);
};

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
