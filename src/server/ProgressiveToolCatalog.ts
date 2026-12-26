import type { RegisteredTool } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { ToolSelectionId } from "../contracts/toolFamilyIds.js";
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
  encodeToolResultCooperatively,
  mcpResultStringAllowance,
  type ToolResultEncoding,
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
  readonly lookupFailure: McpToolLookup["lookupFailure"];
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

const discoveryPageBudgetError = (
  encoded: Extract<ToolResultEncoding, { ok: false }>,
  delivery: ToolResultDelivery,
) =>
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
  );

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

  private async inputSchemaFor(
    registered: RegisteredTool,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted();
    let schema = this.inputSchemas.get(registered);
    if (schema === undefined) {
      schema = (registered.inputSchema?.["~standard"].jsonSchema.input({
        target: "draft-2020-12",
      }) as Record<string, unknown> | undefined) ?? { type: "object" };
      this.inputSchemas.set(registered, schema);
      await dispatchQueuedInterrupts();
      signal.throwIfAborted();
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

  private previewNextStep(count: number): string {
    const capacity = discoveryNameCapacity(this.host.maximumInputElements);
    if (capacity === 0)
      return "Call discover_tools with query set to one tool name. The search may load other matches.";
    if (capacity < count)
      return `Use discover_tools with up to ${String(capacity)} exact tool ${capacity === 1 ? "name" : "names"} in the names array per call.`;
    return "Use discover_tools with the exact names of the tools you want to load.";
  }

  private exactNames(requested: readonly string[]) {
    const names = new Set<string>();
    const excluded = new Map<ToolSelectionId, ExcludedToolFamily>();
    const issues: AnalysisInputIssue[] = [];
    let unknown = false;
    for (const [index, name] of requested.entries()) {
      if (names.has(name)) continue;
      names.add(name);
      if (this.inventory.has(name)) continue;

      const reason = this.host.lookupFailure(name);
      if (reason?.kind === "excluded") excluded.set(reason.selector, reason);
      else unknown = true;
      issues.push({
        path: ["names", index],
        reason: "invalid_value",
        message:
          reason?.kind === "excluded"
            ? reason.selector === reason.family
              ? `${name} needs the ${reason.family} family.`
              : `${name} needs the ${reason.selector} selector or the ${reason.family} family.`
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

  private projectedLoadedCount(
    loading: ReadonlySet<string> | undefined,
  ): number {
    let count = 0;
    for (const [name, { registered }] of this.inventory) {
      if (registered.enabled || loading?.has(name)) count += 1;
    }
    return count;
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
    const tools = [];
    for (const { name, description, fullDescription, registered } of selected) {
      const entry = {
        name,
        description: names !== undefined ? fullDescription : description,
      };
      tools.push(
        input.load
          ? {
              ...entry,
              input_schema: await this.inputSchemaFor(registered, signal),
            }
          : entry,
      );
    }
    let loading: ReadonlySet<string> | undefined;
    if (input.load) {
      loading = new Set(page);
      await dispatchQueuedInterrupts();
      signal.throwIfAborted();
    }
    const result = {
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
            ? this.previewNextStep(selected.length)
            : `Call the returned tool by its original name using input_schema. ${DISCOVERY_REFRESH_GUIDANCE}`,
    } satisfies Omit<
      z.infer<typeof DISCOVER_TOOLS.outputSchema>,
      "profile" | "inventory_count" | "loaded_count"
    >;
    const delivery = this.host.delivery();
    let loadedCount: number;
    let payload: z.output<typeof ownedJsonObjectSchema>;
    let encoded: ToolResultEncoding;
    do {
      loadedCount = this.projectedLoadedCount(loading);
      payload = ownedJsonObjectSchema.parse({
        profile: "hot-cold",
        inventory_count: this.inventory.size,
        loaded_count: loadedCount,
        ...result,
      });
      const prepared = await encodeToolResultCooperatively(
        payload,
        delivery.resultBudgetBytes,
        {
          representations: "structured-and-text",
          targetContent: false,
          signal,
        },
      );
      if (prepared === undefined) throw signal.reason;
      encoded = prepared;
      if (!encoded.ok) await dispatchQueuedInterrupts();
      signal.throwIfAborted();
    } while (loadedCount !== this.projectedLoadedCount(loading));
    if (!encoded.ok)
      return delivery.toErrorToolResult(
        discoveryPageBudgetError(encoded, delivery),
        false,
      );
    if (loading !== undefined) {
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
