import { isInputRequiredResult } from "@modelcontextprotocol/server";
import {
  isToolAdvertised,
  toolSelectionId,
  type ToolFamilyId,
} from "../contracts/toolFamilyIds.js";
import type { AnalysisSettings } from "../application/AnalysisSettings.js";
import { DEFAULT_MCP_MAX_INPUT_ELEMENTS } from "../config/mcpInputBudget.js";
import {
  DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  type McpToolsListPageBudget,
} from "../config/mcpToolsListPageBudget.js";
import type {
  CallToolResult,
  Implementation,
  Icon,
  McpServerOptions,
  RegisteredTool,
  RegisteredPrompt,
  ServerContext,
  PromptCallback,
  ScopeChallengeHandler,
  StandardSchemaWithJSON,
  ToolAnnotations,
  ToolCallback,
  Transport,
} from "@modelcontextprotocol/server";
import type { CompactInputSchemaPresentation } from "../contracts/compactInputSchema.js";
import {
  advertiseToolInput,
  type AdvertisedToolPresentation,
} from "../contracts/advertisedTool.js";
import {
  hasGuaranteedObjectOutputRoot,
  omitAdvertisedOutputJsonSchema,
  transformAdvertisedInputJsonSchema,
} from "../contracts/toolSchemaMetadata.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";
import { toolReturnsTargetContent } from "../contracts/toolEffects.js";
import {
  mcpInputRefusal,
  inputIssueDiagnostic,
  type InputValidation,
} from "./mcpInputRefusal.js";
import {
  projectedErrorEncoding,
  type ToolResultDelivery,
} from "./ToolResultDelivery.js";
import { RequestTrackingMcpServer } from "./RequestTrackingMcpServer.js";
import {
  AnalysisOutputError,
  AnalysisTargetFailureError,
} from "../domain/analysisErrorCore.js";
import {
  DISCOVER_TOOLS,
  progressiveCatalogIdentity,
  type CatalogIdentity,
} from "../contracts/catalog/catalogDiscovery.js";
import { ProgressiveToolCatalog } from "./ProgressiveToolCatalog.js";
import type {
  ToolAdmission,
  WithAdmittedAnalysis,
} from "./analysisAdmission.js";
import { toolInputRegistration } from "./evidenceInputRegistration.js";
import {
  currentMcpToolRequest,
  type McpToolRequest,
} from "./McpToolRequest.js";
import type { PromptCompletionSource } from "./promptCompletion.js";
import {
  advertisedToolPresentation,
  resolveMcpOutputSchemaProfile,
  type McpOutputSchemaProfile,
  COMPACT_INPUT_SCHEMA_PRESENTATION,
} from "../contracts/mcpSchemaPresentation.js";
import { ErrorEvidenceTransport } from "./ErrorEvidenceTransport.js";
import type { ToolLookupFailure } from "./mcpToolLookupRefusal.js";
import type {
  AdvertisedToolCatalog,
  AdvertisedToolDescriptor,
} from "./toolCatalogSearch.js";
import { isRecord } from "../kernel/isRecord.js";
import { INSPECT_ANALYSIS_VIEW_OPERATION } from "../domain/analysisView/analysisViewErrors.js";
import type { EvidenceLookup } from "../application/EvidenceInputResolver.js";
import { registerRetainedEvidenceResource } from "./retainedEvidenceResource.js";

export const advertisedSchema = (
  jsonSchema: StandardSchemaWithJSON["~standard"]["jsonSchema"],
): StandardSchemaWithJSON => ({
  "~standard": {
    version: 1,
    vendor: "rea",
    jsonSchema,
    validate: (value) => ({ value }),
  },
});

const hasAdvertisedInputJsonSchema = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false;
  const standard = Reflect.get(value, "~standard");
  if (typeof standard !== "object" || standard === null) return false;
  const jsonSchema = Reflect.get(standard, "jsonSchema");
  return (
    typeof jsonSchema === "object" &&
    jsonSchema !== null &&
    Reflect.get(jsonSchema, "input") !== undefined
  );
};

export interface StandardToolRegistration {
  readonly title?: string;
  readonly description?: string;
  readonly inputSchema?: StandardSchemaWithJSON;
  readonly outputSchema?: StandardSchemaWithJSON;
  readonly annotations?: ToolAnnotations;
  readonly icons?: Icon[];
  readonly scopeChallenge?: ScopeChallengeHandler;
  readonly _meta?: Record<string, unknown>;
}

export interface ServerCloseHookOptions {
  readonly failureMessage?: string | undefined;
  readonly alwaysAggregate?: boolean | undefined;
}

interface RegisteredCloseHook {
  readonly close: () => Promise<void>;
  readonly failureMessage: string | undefined;
  readonly alwaysAggregate: boolean;
}

export class EvidenceMcpServerCore extends RequestTrackingMcpServer {
  private readonly registrations = new Map<string, RegisteredTool>();
  private readonly closeHooks: RegisteredCloseHook[] = [];
  private readonly transportCloseHooks: (() => void)[] = [];
  private transportOncloseInstalled = false;
  private progressiveCatalog: ProgressiveToolCatalog | undefined;
  private discoveryTool: RegisteredTool | undefined;
  private catalogChangeDepth = 0;
  private catalogChanged = false;
  analysisSettings: AnalysisSettings | undefined;
  withAdmittedAnalysis: WithAdmittedAnalysis | undefined;
  toolAdmission: ToolAdmission | undefined;
  private identity: CatalogIdentity | undefined;
  private progressiveIdentity: CatalogIdentity | undefined;

  registerCloseHook(
    close: () => Promise<void>,
    options: ServerCloseHookOptions = {},
  ): void {
    this.closeHooks.push({
      close: async () => close(),
      failureMessage: options.failureMessage,
      alwaysAggregate: options.alwaysAggregate === true,
    });
  }

  registerTransportCloseHook(onClose: () => void): void {
    this.transportCloseHooks.push(onClose);
    if (this.transportOncloseInstalled) return;
    this.transportOncloseInstalled = true;
    const previousOnclose = this.server.onclose;
    this.server.onclose = () => {
      try {
        previousOnclose?.();
      } finally {
        for (const hook of this.transportCloseHooks) {
          try {
            hook();
          } catch {
            // Hooks own their own error logging; one failure must not block the rest.
          }
        }
      }
    };
  }

  protected async closeProtocol(): Promise<void> {
    return super.close();
  }

  protected async closeRegisteredHooks(): Promise<void> {
    if (this.closeHooks.length === 0) return;
    await this.settleCloseTasks(this.closeHooks.map((hook) => hook.close()));
  }

  override async close(): Promise<void> {
    await this.settleCloseTasks([
      this.closeProtocol(),
      ...this.closeHooks.map((hook) => hook.close()),
    ]);
  }

  private async settleCloseTasks(
    tasks: readonly Promise<void>[],
  ): Promise<void> {
    const results = await Promise.allSettled(tasks);
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length === 0) return;
    const alwaysAggregateHook = [...this.closeHooks]
      .reverse()
      .find((hook) => hook.alwaysAggregate);
    if (alwaysAggregateHook !== undefined)
      throw new AggregateError(
        failures,
        alwaysAggregateHook.failureMessage ?? "REA server cleanup failed",
      );
    if (failures.length === 1) throw failures[0];
    const message =
      [...this.closeHooks]
        .reverse()
        .find((hook) => hook.failureMessage !== undefined)?.failureMessage ??
      "REA server cleanup failed";
    throw new AggregateError(failures, message);
  }

  get catalogIdentity(): CatalogIdentity {
    if (this.identity === undefined)
      throw new Error("MCP catalog identity has not been configured");
    if (this.progressiveCatalog === undefined) return this.identity;
    return (this.progressiveIdentity ??= progressiveCatalogIdentity(
      this.identity,
    ));
  }

  enableProgressiveCatalog(): void {
    if (this.progressiveCatalog !== undefined) return;
    const { name, ...config } = DISCOVER_TOOLS;
    const presented = this.presentInput(name, config);
    const adapter = super.registerTool(
      name,
      {
        ...config,
        ...presented,
        inputSchema: advertisedSchema(
          (presented.inputSchema ?? config.inputSchema)["~standard"].jsonSchema,
        ),
        outputSchema: advertisedSchema(
          config.outputSchema["~standard"].jsonSchema,
        ),
      },
      this.scopedTool(
        name,
        config.inputSchema,
        config.outputSchema,
        (input, { mcpReq }) => catalog.discover(input, mcpReq.signal),
      ),
    );
    const catalog: ProgressiveToolCatalog = new ProgressiveToolCatalog(
      this.registrations,
      adapter,
      {
        batchChanges: (change) => {
          this.catalogChangeDepth++;
          try {
            change();
          } finally {
            this.catalogChangeDepth--;
            if (this.catalogChangeDepth === 0 && this.catalogChanged) {
              this.catalogChanged = false;
              super.sendToolListChanged();
            }
          }
        },
        delivery: () => this.delivery,
        maximumInputElements: this.maximumInputElements,
        lookupFailure: (name) => this.toolLookupFailure(name),
      },
    );
    this.discoveryTool = adapter;
    this.progressiveCatalog = catalog;
  }

  override sendToolListChanged(): void {
    if (this.catalogChangeDepth > 0) this.catalogChanged = true;
    else super.sendToolListChanged();
  }

  private evidenceLookup: EvidenceLookup | undefined;
  private servesRetainedEvidence = false;

  serveRetainedEvidence(lookup: EvidenceLookup | undefined): void {
    if (lookup !== undefined) this.evidenceLookup = lookup;
    if (this.servesRetainedEvidence) return;
    this.servesRetainedEvidence = true;
    registerRetainedEvidenceResource(this, () => ({
      lookup: this.evidenceLookup,
      budgetBytes: this.delivery.resultBudgetBytes,
      recovery: (evidenceId) =>
        this.delivery.retainedEvidenceRecovery(evidenceId),
      listBundle: this.advertisesTool("get_evidence_bundle"),
    }));
  }

  attachRuntime(
    recordEvidence: EvidenceWriter["recordEvidence"] | undefined,
    delivery: ToolResultDelivery,
    identity: CatalogIdentity,
  ): void {
    if (
      this.identity !== undefined &&
      this.identity.digests.combined_sha256 !== identity.digests.combined_sha256
    )
      throw new Error("MCP catalog identity does not match runtime");
    this.recordEvidence = recordEvidence;
    this.delivery = delivery.withMaximumInputElements(
      this.maximumInputElements,
    );
    this.identity = identity;
    this.progressiveIdentity = undefined;
  }

  protected promptCompletion: PromptCompletionSource | undefined;
  bindPromptCompletion(
    completion: PromptCompletionSource,
  ): PromptCompletionSource {
    this.promptCompletion = completion;
    return completion;
  }

  registerCanonicalPrompt<Args extends StandardSchemaWithJSON>(
    name: string,
    config: { title?: string; description?: string; argsSchema: Args },
    callback: PromptCallback<Args>,
  ): RegisteredPrompt {
    return super.registerPrompt(name, config, callback);
  }
  private readonly presentation: AdvertisedToolPresentation;
  private readonly maximumInputElements: number;
  private readonly evidenceReferenceAlternatives = new Set<string>();

  protected registerEvidenceReferenceAlternative(name: string): void {
    this.evidenceReferenceAlternatives.add(name);
  }

  constructor(
    info: Implementation,
    options: McpServerOptions,
    private recordEvidence: EvidenceWriter["recordEvidence"] | undefined,
    public delivery: ToolResultDelivery,
    compactPresentation: CompactInputSchemaPresentation = COMPACT_INPUT_SCHEMA_PRESENTATION,
    outputSchemaProfile:
      | McpOutputSchemaProfile
      | "recorded" = resolveMcpOutputSchemaProfile(undefined),
    identity?: CatalogIdentity,
    private readonly toolScope?: {
      readonly families: ReadonlySet<string> | undefined;
      readonly familyForTool: (name: string) => ToolFamilyId | undefined;
    },
    recordedTools?: ReadonlySet<string>,
    readonly toolsListPageBudget: McpToolsListPageBudget = DEFAULT_MCP_TOOLS_LIST_PAGE_BUDGET,
  ) {
    const maximumInputElements =
      options.maxToolInputElements ?? DEFAULT_MCP_MAX_INPUT_ELEMENTS;
    super(info, { ...options, maxToolInputElements: maximumInputElements });
    this.maximumInputElements = maximumInputElements;
    this.delivery = delivery.withMaximumInputElements(maximumInputElements);
    this.presentation = advertisedToolPresentation(
      outputSchemaProfile,
      compactPresentation,
      recordedTools,
    );
    this.identity = identity;
  }

  override registerTool<
    OutputArgs extends StandardSchemaWithJSON,
    InputArgs extends StandardSchemaWithJSON | undefined = undefined,
  >(
    name: string,
    config: {
      title?: string;
      description?: string;
      inputSchema?: InputArgs;
      outputSchema?: OutputArgs;
      annotations?: ToolAnnotations;
      icons?: Icon[];
      scopeChallenge?: ScopeChallengeHandler;
      _meta?: Record<string, unknown>;
    },
    callback: ToolCallback<InputArgs>,
  ): RegisteredTool {
    const advertised = this.advertisesTool(name);
    const presented = advertised ? this.presentInput(name, config) : config;
    const outputSchema =
      this.presentation.output === undefined &&
      config.outputSchema !== undefined &&
      hasGuaranteedObjectOutputRoot(config.outputSchema)
        ? omitAdvertisedOutputJsonSchema(config.outputSchema)
        : config.outputSchema;
    const registeredConfig = {
      ...config,
      ...presented,
      ...(presented.inputSchema === undefined
        ? {}
        : {
            inputSchema: advertisedSchema(
              presented.inputSchema["~standard"].jsonSchema,
            ),
          }),
      ...(outputSchema === undefined
        ? {}
        : {
            outputSchema: advertisedSchema(
              outputSchema["~standard"].jsonSchema,
            ),
          }),
    };
    const scoped = this.scopedTool(
      name,
      config.inputSchema,
      config.outputSchema,
      callback,
    );
    const registered = this.bindTool(
      name,
      registeredConfig,
      config.inputSchema === undefined
        ? (context: ServerContext) => scoped(undefined, context)
        : scoped,
    );
    if (!advertised) registered.disable();
    return registered;
  }

  private scopedTool<Args extends StandardSchemaWithJSON | undefined>(
    name: string,
    schema: Args,
    outputSchema: StandardSchemaWithJSON | undefined,
    callback: ToolCallback<Args>,
  ): ToolCallback<StandardSchemaWithJSON> {
    const registration = toolInputRegistration(schema);
    if (registration?.canReferenceEvidence === true)
      this.registerEvidenceReferenceAlternative(name);
    const advertisesViewReader = this.advertisesTool(
      INSPECT_ANALYSIS_VIEW_OPERATION,
    );
    const isViewReaderEnabled = () =>
      this.registrations.get(INSPECT_ANALYSIS_VIEW_OPERATION)?.enabled === true;
    return async (input, original) => {
      const request = currentMcpToolRequest();
      request?.beginHandler();
      try {
        const context =
          request === undefined
            ? original
            : {
                ...original,
                mcpReq: {
                  ...original.mcpReq,
                  signal: request.withCancellation(original.mcpReq.signal),
                },
              };
        let parsed: unknown;
        if (schema !== undefined) {
          const validated = await schema["~standard"].validate(input);
          context.mcpReq.signal.throwIfAborted();
          const selection = {
            detail: isRecord(input) ? input.detail : undefined,
            pageable:
              advertisesViewReader && this.delivery.canPageRetainedEvidence,
            isViewReaderEnabled,
            record: this.recordEvidence,
          };
          if (validated.issues !== undefined) {
            const validation = {
              input,
              issues: validated.issues,
              schema: registration?.schema,
            };
            const refuse = () => this.inputRefusal(name, validation, request);
            if (request?.tool !== name) return await refuse();
            request.deliverInputRefusal = () => {
              request.deliverySelection = selection;
              return this.analysisSettings === undefined
                ? refuse()
                : this.analysisSettings.run(refuse);
            };
            return { isError: true, content: [] };
          }
          parsed = validated.value;
          if (request?.tool === name) {
            if (registration !== undefined)
              request.captureCallerParameters(name, input, parsed);
            request.deliverySelection = selection;
          }
        }
        const invoke = () =>
          schema === undefined
            ? (callback as ToolCallback<undefined>)(context)
            : (callback as ToolCallback<StandardSchemaWithJSON>)(
                parsed,
                context,
              );
        const result = await this.invokeTool(
          name,
          outputSchema,
          invoke,
          context.mcpReq.signal,
        );
        if (request !== undefined)
          request.projectedErrorEncoding = projectedErrorEncoding(result);
        return result;
      } finally {
        request?.finishHandler();
      }
    };
  }

  private async invokeTool(
    name: string,
    schema: StandardSchemaWithJSON | undefined,
    invoke: () => ReturnType<ToolCallback>,
    signal: AbortSignal,
  ) {
    let result: Awaited<ReturnType<ToolCallback>>;
    try {
      result = await (this.analysisSettings === undefined
        ? invoke()
        : this.analysisSettings.run(invoke));
    } catch (cause: unknown) {
      if (!(cause instanceof AnalysisTargetFailureError)) throw cause;
      return this.delivery.toErrorToolResult(cause, true);
    }
    if (schema === undefined || isInputRequiredResult(result) || result.isError)
      return result;
    const content = result.structuredContent;
    if (content !== undefined) {
      const validation = await schema["~standard"].validate(content);
      signal.throwIfAborted();
      if (validation.issues === undefined) return result;
    }
    const error = new AnalysisOutputError(
      name,
      content === undefined
        ? "The tool omitted required structured content."
        : "The structured content does not match the tool's output schema.",
      {
        remediationAction:
          "Do not retry this call. Keep the original input and report the tool name and error to the REA maintainer.",
      },
    );
    return this.delivery.toErrorToolResult(
      error,
      toolReturnsTargetContent(name),
    );
  }

  private async inputRefusal(
    tool: string,
    validation: InputValidation,
    request: McpToolRequest | undefined,
  ): Promise<CallToolResult> {
    const error = mcpInputRefusal({
      tool,
      validation,
      budget: this.delivery.resultBudgetBytes,
      admission: this.toolAdmission,
    });
    const result = await this.delivery.toErrorToolResult(
      error,
      toolReturnsTargetContent(tool),
    );
    if (request !== undefined) {
      const encoded = projectedErrorEncoding(result);
      request.projectedErrorEncoding =
        encoded?.ok === false
          ? {
              ...encoded,
              inputDiagnostic: inputIssueDiagnostic(validation.issues),
            }
          : encoded;
    }
    return result;
  }

  private presentInput<Schema>(
    name: string,
    config: { readonly description?: string; readonly inputSchema?: Schema },
  ): { description?: string; inputSchema?: Schema } {
    const { description, inputSchema } = config;
    const { input } = this.presentation;
    if (inputSchema === undefined || !hasAdvertisedInputJsonSchema(inputSchema))
      return config;
    let draft2020:
      | {
          readonly description: string | undefined;
          readonly inputSchema: Record<string, unknown> | undefined;
        }
      | undefined;
    const projectDraft2020 = () => {
      if (draft2020 !== undefined) return draft2020;
      const projected = (inputSchema as StandardSchemaWithJSON)[
        "~standard"
      ].jsonSchema.input({ target: "draft-2020-12" });
      draft2020 = isRecord(projected)
        ? advertiseToolInput(description, projected, input)
        : { description, inputSchema: undefined };
      return draft2020;
    };
    return {
      ...this.describeTool(name, () => projectDraft2020().description),
      inputSchema: transformAdvertisedInputJsonSchema(
        inputSchema,
        (projected) =>
          advertiseToolInput(description, projected, input).inputSchema,
        (target) =>
          target === "draft-2020-12"
            ? projectDraft2020().inputSchema
            : undefined,
      ),
    };
  }

  protected describeTool(
    _name: string,
    advertised: () => string | undefined,
  ): { description?: string } {
    const described = advertised();
    return described === undefined ? {} : { description: described };
  }

  get advertisedToolFamilies(): ReadonlySet<string> | undefined {
    return this.toolScope?.families;
  }

  advertisesTool(name: string): boolean {
    return isToolAdvertised(
      this.advertisedToolFamilies,
      name,
      this.toolScope?.familyForTool(name),
    );
  }

  advertisesFamily(family: string): boolean {
    return (
      this.advertisedToolFamilies === undefined ||
      this.advertisedToolFamilies.has(family)
    );
  }

  protected bindTool(
    name: string,
    config: StandardToolRegistration,
    callback: ToolCallback<StandardSchemaWithJSON | undefined>,
  ): RegisteredTool {
    const registered = super.registerTool(
      name,
      config as never,
      callback as never,
    );
    this.registrations.set(name, registered);
    return registered;
  }

  private discoveryAvailable(): boolean {
    return (
      this.progressiveCatalog !== undefined &&
      this.discoveryTool?.enabled === true
    );
  }

  private toolLookupFailure(name: string): ToolLookupFailure | undefined {
    const tool =
      this.registrations.get(name) ??
      (name === DISCOVER_TOOLS.name ? this.discoveryTool : undefined);
    if (tool === undefined)
      return this.registrations.size === 0 && this.discoveryTool === undefined
        ? undefined
        : { kind: "unknown" };
    if (tool.enabled) return undefined;
    if (this.discoveryAvailable() && this.progressiveCatalog?.isUnloaded(name))
      return { kind: "unloaded" };
    const family = this.toolScope?.familyForTool(name);
    const selected = this.advertisedToolFamilies;
    return family !== undefined &&
      selected !== undefined &&
      !isToolAdvertised(selected, name, family)
      ? {
          kind: "excluded",
          family,
          selected,
          selector: toolSelectionId(name, family),
        }
      : undefined;
  }

  private advertisedToolCatalog(): AdvertisedToolCatalog {
    const tools: AdvertisedToolDescriptor[] = [];
    for (const [name, registered] of this.registrations) {
      if (registered.enabled)
        tools.push({ name, description: registered.description });
    }
    const discoveryAvailable = this.discoveryAvailable();
    if (discoveryAvailable)
      tools.push({
        name: DISCOVER_TOOLS.name,
        description:
          this.discoveryTool?.description ?? DISCOVER_TOOLS.description,
      });
    return { tools, discoveryAvailable };
  }

  override connect(transport: Transport): Promise<void> {
    if (!this.isConnected()) this.progressiveCatalog?.reset();
    return super.connect(
      new ErrorEvidenceTransport(
        transport,
        () => this.recordEvidence,
        () => this.delivery,
        () => this.withAdmittedAnalysis,
        this.presentation.output,
        this.maximumInputElements,
        this.toolsListPageBudget,
        {
          advertised: () => this.advertisedToolCatalog(),
          lookupFailure: (name) => this.toolLookupFailure(name),
          canReferenceEvidence: (name) =>
            this.evidenceReferenceAlternatives.has(name),
          importAvailability: () => {
            const name = "import_evidence_bundle";
            if (this.registrations.get(name)?.enabled === true) return "loaded";
            return this.toolLookupFailure(name)?.kind === "unloaded"
              ? "unloaded"
              : undefined;
          },
        },
      ),
    );
  }
}
