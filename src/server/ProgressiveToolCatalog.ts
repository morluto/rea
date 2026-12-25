import type { RegisteredTool } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { ToolFamilyId } from "../contracts/toolFamilyIds.js";
import { err, ok } from "../domain/result.js";
import {
  excludedFamilyRecovery,
  type ExcludedToolFamily,
  type McpToolLookup,
} from "./mcpToolLookupRefusal.js";
import { discoveryNameCapacity } from "./mcpRecoveryAdmission.js";
import { excerptEnd } from "../domain/excerpt.js";
import {
  AnalysisInputError,
  type AnalysisInputIssue,
  AnalysisResourceConstraintError,
} from "../domain/analysisErrorCore.js";
import { ownedJsonObjectSchema } from "../domain/jsonValue.js";
import {
  encodeToolResult,
  mcpResultStringAllowance,
} from "./toolResultEncoding.js";
import { mcpResponseBudgetLimit } from "../config/mcpResponseBudget.js";
import { dispatchQueuedInterrupts } from "../process/queuedInterrupts.js";
import type { ToolResultDelivery } from "./ToolResultDelivery.js";
import {
  DISCOVER_TOOLS,
  DISCOVERY_REFRESH_GUIDANCE,
  HOT_TOOL_NAMES,
} from "../contracts/catalog/catalogDiscovery.js";
import {
  createSearchableCatalogTool,
  rankCatalogToolMatches,
  type SearchableCatalogTool,
} from "./toolCatalogSearch.js";

interface CatalogHost {
  readonly maximumInputElements: number;
  readonly batchChanges: (change: () => void) => void;
  readonly delivery: () => ToolResultDelivery;
  readonly disabledReason: McpToolLookup["disabledReason"];
}

type CatalogListing = {
  registered: RegisteredTool;
  description: string;
  fullDescription: string;
};
const catalogListing = (registered: RegisteredTool): CatalogListing => {
  const fullDescription = registered.description ?? "";
  return {
    registered,
    description: fullDescription.slice(0, excerptEnd(fullDescription, 240)),
    fullDescription,
  };
};

const previewNextStep = (
  count: number,
  maximumInputElements: number,
): string => {
  const capacity = discoveryNameCapacity(maximumInputElements);
  if (capacity === 0)
    return "Call discover_tools with query set to one tool name. The search may load other matches.";
  if (capacity < count)
    return `Use discover_tools with up to ${String(capacity)} exact tool ${capacity === 1 ? "name" : "names"} in the names array per call.`;
  return "Use discover_tools with the exact names of the tools you want to load.";
};

export class ProgressiveToolCatalog {
  private readonly tools: ReadonlyMap<string, CatalogListing>;
  private readonly inventory: ReadonlyMap<string, CatalogListing>;
  private browseNames: readonly string[] | undefined;
  private searchableTools: readonly SearchableCatalogTool[] | undefined;
  private readonly inputSchemas = new WeakMap<
    RegisteredTool,
    Record<string, unknown>
  >();

  constructor(
    registrations: ReadonlyMap<string, RegisteredTool>,
    adapter: RegisteredTool,
    private readonly host: CatalogHost,
  ) {
    const tools = new Map<string, CatalogListing>();
    for (const [name, registered] of registrations)
      if (registered.enabled) tools.set(name, catalogListing(registered));
    this.tools = tools;
    const inventory = new Map(tools);
    inventory.set(DISCOVER_TOOLS.name, catalogListing(adapter));
    this.inventory = inventory;
    this.reset();
  }

  reset(): void {
    this.host.batchChanges(() => {
      for (const [name, { registered }] of this.tools) {
        if (registered.enabled && !HOT_TOOL_NAMES.has(name))
          registered.disable();
      }
    });
  }

  isUnloaded(name: string): boolean {
    return this.tools.get(name)?.registered.enabled === false;
  }

  private inputSchemaFor(registered: RegisteredTool): Record<string, unknown> {
    let schema = this.inputSchemas.get(registered);
    if (schema === undefined) {
      schema = (registered.inputSchema?.["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      }) as Record<string, unknown> | undefined) ?? { type: "object" };
      this.inputSchemas.set(registered, schema);
    }
    return schema;
  }

  private rankMatches(query: string | undefined): readonly string[] {
    const normalized = (query ?? "").trim().toLowerCase();
    if (normalized === "")
      return (this.browseNames ??= [...this.tools.keys()].sort());
    const words = [...new Set(normalized.split(/\s+/u))];
    this.searchableTools ??= Array.from(
      this.tools,
      ([name, { fullDescription }]) =>
        createSearchableCatalogTool(name, fullDescription),
    );
    return rankCatalogToolMatches(this.searchableTools, words, "any");
  }

  private exactNames(requested: readonly string[]) {
    const names = new Set<string>();
    const excluded = new Map<ToolFamilyId, ExcludedToolFamily>();
    const issues: AnalysisInputIssue[] = [];
    let unknown = false;
    for (const [index, name] of requested.entries()) {
      if (names.has(name)) continue;
      names.add(name);
      if (this.inventory.has(name)) continue;

      const reason = this.host.disabledReason(name);
      if (reason?.kind === "excluded") excluded.set(reason.family, reason);
      else unknown = true;
      issues.push({
        path: ["names", index],
        reason: "invalid_value",
        message:
          reason?.kind === "excluded"
            ? `${name} needs the ${reason.family} family.`
            : name,
      });
    }
    if (issues.length === 0) return ok([...names]);

    const [first, ...rest] = excluded.values();
    const guidance = [];
    if (unknown)
      guidance.push("Search with query to find exact in-scope names.");
    if (first !== undefined) guidance.push(excludedFamilyRecovery(first, rest));
    return err(
      new AnalysisInputError(
        DISCOVER_TOOLS.name,
        {
          userMessage: "Unknown or excluded tool names. No tools were loaded.",
          remediationAction: guidance.join(" "),
          conformsToInputContract: true,
        },
        issues,
      ),
    );
  }

  async discover(
    input: z.infer<typeof DISCOVER_TOOLS.inputSchema>,
    signal: AbortSignal,
  ) {
    const requested =
      input.names === undefined ? undefined : this.exactNames(input.names);
    if (requested?.ok === false)
      return this.host.delivery().toErrorToolResult(requested.error, false);
    const names = requested?.value;
    const matches = names ?? this.rankMatches(input.query);
    const page =
      names ?? matches.slice(input.offset, input.offset + input.limit);
    const selected = page.map((name) => ({
      name,
      ...this.inventory.get(name)!,
    }));
    const tools = selected.map(
      ({ name, description, fullDescription, registered }) => ({
        name,
        description: names !== undefined ? fullDescription : description,
        ...(input.load
          ? { input_schema: this.inputSchemaFor(registered) }
          : {}),
      }),
    );
    let loadedCount = 0;
    if (input.load) {
      await dispatchQueuedInterrupts();
      signal.throwIfAborted();
      for (const { registered } of selected) {
        if (!registered.enabled) loadedCount += 1;
      }
    }
    for (const { registered } of this.inventory.values()) {
      if (registered.enabled) loadedCount += 1;
    }
    const result: z.infer<typeof DISCOVER_TOOLS.outputSchema> = {
      profile: "hot-cold",
      inventory_count: this.inventory.size,
      loaded_count: loadedCount,
      total_matches: matches.length,
      next_offset:
        names === undefined && input.offset + page.length < matches.length
          ? input.offset + page.length
          : null,
      tools,
      next_step:
        selected.length === 0
          ? matches.length === 0
            ? "No matches. Try fewer or different task keywords, or browse without query."
            : "No remaining matches at this offset. Use offset 0 to restart this query, or select an earlier offset."
          : !input.load
            ? previewNextStep(selected.length, this.host.maximumInputElements)
            : `Call the returned tool by its original name using input_schema. ${DISCOVERY_REFRESH_GUIDANCE}`,
    };
    const payload = ownedJsonObjectSchema.parse(result);
    const delivery = this.host.delivery();
    const encoded = encodeToolResult(payload, delivery.resultBudgetBytes);
    if (!encoded.ok)
      return delivery.toErrorToolResult(
        new AnalysisResourceConstraintError(
          DISCOVER_TOOLS.name,
          "transport",
          "The discovery page exceeds the reply budget. No tools were loaded.",
          {
            result_budget_bytes: delivery.resultBudgetBytes,
            response_bytes_at_least: encoded.bytesAtLeast,
            constraint: encoded.constraint,
          },
          encoded.constraint === "string-length"
            ? mcpResultStringAllowance(
                "Request fewer exact names or a smaller limit, then retry.",
              )
            : {
                remediationAction:
                  "Reduce limit or request fewer exact names, then retry.",
                limit: mcpResponseBudgetLimit(delivery.maximumResponseBytes),
              },
        ),
        false,
      );
    if (input.load) {
      signal.throwIfAborted();
      this.host.batchChanges(() => {
        for (const { registered } of selected) {
          if (!registered.enabled) registered.enable();
        }
      });
    }
    return {
      content: [{ type: "text" as const, text: encoded.text }],
      structuredContent: payload,
    };
  }
}
