import {
  specTypeSchemas,
  type JSONRPCRequest,
} from "@modelcontextprotocol/server";
import { discoveryNameCapacity } from "./mcpRecoveryAdmission.js";
import { toolPackForFamilies } from "../contracts/mcpToolPacks.js";
import {
  isToolSelectionId,
  type ToolFamilyId,
  type ToolSelectionId,
} from "../contracts/toolFamilyIds.js";
import {
  type AdvertisedToolCatalog,
  formatUnknownMcpToolMessage,
} from "./toolCatalogSearch.js";

export interface ExcludedToolFamily {
  readonly kind: "excluded";
  readonly family: ToolFamilyId;
  readonly selector: ToolSelectionId;
  readonly selected: ReadonlySet<string>;
}

export type ToolLookupFailure =
  | { readonly kind: "unknown" }
  | { readonly kind: "unloaded" }
  | ExcludedToolFamily;

export interface McpToolLookup {
  readonly advertised: () => AdvertisedToolCatalog;
  readonly lookupFailure: (name: string) => ToolLookupFailure | undefined;
}

export const excludedFamilyRecovery = (
  { family, selected, selector }: ExcludedToolFamily,
  others: readonly ExcludedToolFamily[] = [],
): string => {
  const families = [
    ...new Set([family, ...others.map((other) => other.family)]),
  ];
  const scope =
    families.length === 1
      ? `the ${family} family`
      : `the ${families.join(" and ")} families`;
  const additions = new Set([
    selector,
    ...others.map((other) => other.selector),
  ]);
  if (additions.has("application")) additions.delete("views");
  const addIds = [...additions].join(",");
  const retained = [...selected].filter(
    (id) => !(id === "views" && additions.has("application")),
  );
  const required = [...retained, ...additions];
  const pack = selected.has("views")
    ? undefined
    : toolPackForFamilies(required);
  const setup = "npx rea-agents@latest setup --client <id>";
  const add = `Add ${addIds} to their existing --tool-families list`;
  const action =
    pack !== undefined
      ? `${add}, or replace the selection with ${setup} --tool-pack ${pack}`
      : required.every(isToolSelectionId)
        ? `Add ${addIds} with ${setup} --tool-families ${required.join(",")}`
        : add;
  return `This connection excludes ${scope}. Ask the user before changing the tool selection. ${action}. Save needed Evidence and restart the client.`;
};

export const mcpToolLookupRefusal = (
  request: JSONRPCRequest,
  lookup: McpToolLookup,
  maximumInputElements: number,
): string | undefined => {
  const requested = request.params?.["name"];
  if (typeof requested !== "string") return undefined;
  const reason = lookup.lookupFailure(requested);
  if (reason === undefined) return undefined;
  const envelope =
    specTypeSchemas.CallToolRequest["~standard"].validate(request);
  if (envelope.issues !== undefined) return undefined;
  if (reason.kind === "unknown")
    return formatUnknownMcpToolMessage(requested, lookup.advertised());
  if (reason.kind === "unloaded") {
    const quoted = JSON.stringify(requested);
    const exact = discoveryNameCapacity(maximumInputElements) > 0;
    const selection = exact ? `names: [${quoted}]` : `query: ${quoted}`;
    return `MCP tool ${requested} is in scope but not loaded on this connection. Call discover_tools with ${selection} to load it and read its input schema, then call it again.${exact ? "" : " The search may load other matches."}`;
  }
  return `Tool ${requested} disabled. ${excludedFamilyRecovery(reason)}`;
};
