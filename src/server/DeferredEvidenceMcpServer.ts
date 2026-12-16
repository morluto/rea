import type {
  RegisteredTool,
  RegisteredPrompt,
  StandardSchemaWithJSON,
  ToolCallback,
  PromptCallback,
} from "@modelcontextprotocol/server";
import type { PromptCompletionSource } from "./promptCompletion.js";
import type { RecordedMcpCatalog } from "../recordedMcpCatalog.js";
import type { CompactInputSchemaPresentation } from "../contracts/compactInputSchema.js";
import type { ToolResultDelivery } from "./ToolResultDelivery.js";
import {
  EvidenceMcpServerCore,
  type StandardToolRegistration,
} from "./EvidenceMcpServerCore.js";
import { currentMcpRequestSignal } from "./ErrorEvidenceTransport.js";
import type { McpToolsListPageBudget } from "../config/mcpToolsListPageBudget.js";
import { promptArgumentsSchema } from "./promptArguments.js";
import { SERVER_START_FAILED } from "./serverStartFailure.js";
import { OwnerCancellation } from "../domain/analysisErrorCore.js";
import { isToolFamilyAdvertised } from "../contracts/toolFamilyIds.js";
import { serverInstructions } from "./serverInstructions.js";

type ToolConfig = StandardToolRegistration;
type InputCallback = ToolCallback<StandardSchemaWithJSON>;
interface DeferredTool {
  readonly registered: RegisteredTool;
  readonly input: Record<string, unknown>;
  readonly output: Record<string, unknown> | undefined;
  callback?: InputCallback;
}
interface DeferredPrompt {
  readonly registered: RegisteredPrompt;
  callback?: PromptCallback<StandardSchemaWithJSON>;
}

/** Borrow the build-owned wire projection while retaining the canonical parser. */
const recordedProjection = (
  schema: StandardSchemaWithJSON,
  projection: Record<string, unknown>,
): StandardSchemaWithJSON => ({
  "~standard": {
    ...schema["~standard"],
    jsonSchema: { input: () => projection, output: () => projection },
  },
});

/** One SDK server, with async canonical validation installed on first use. */
export class DeferredEvidenceMcpServer extends EvidenceMcpServerCore {
  private readonly tools = new Map<string, DeferredTool>();
  private readonly prompts = new Map<string, DeferredPrompt>();
  private loading: Promise<void> | undefined;
  /** Close cancels in-flight startup rather than waiting for it to finish. */
  private readonly startup = new AbortController();
  private closing = false;
  private closeAttempt: Promise<void> | undefined;
  private protocolClosed = false;
  private runtimeClosed = false;
  private runtimeCleanup: (() => Promise<void>) | undefined;
  private materializing = false;
  private readonly canAdvertise: (tool: string) => boolean;

  constructor(
    catalog: RecordedMcpCatalog,
    delivery: ToolResultDelivery,
    private readonly initialize: (
      server: DeferredEvidenceMcpServer,
      signal: AbortSignal,
    ) => Promise<void>,
    options: {
      readonly maximumInputElements?: number | undefined;
      // Recorded tools carry their presented schemas. The selected presentation
      // still applies to transport discovery, which is not recorded.
      readonly compactPresentation?: CompactInputSchemaPresentation | undefined;
      /** Selected tools/list page budget; absent keeps the default page. */
      readonly toolsListPageBudget?: McpToolsListPageBudget | undefined;
      readonly identity?: RecordedMcpCatalog["identity"] | undefined;
      readonly toolFamilies?: ReadonlySet<string> | undefined;
      /** Serve build-recorded compact output advertisements instead of omitting outputs. */
      readonly outputProfile?: "off" | "compact" | undefined;
    } = {},
  ) {
    const families = options.toolFamilies;
    const recordedCompactTools =
      options.outputProfile === "compact"
        ? new Set(Object.keys(catalog.compactOutputSchemas ?? {}))
        : undefined;
    const advertisesTool = (tool: string) =>
      isToolFamilyAdvertised(families, catalog.toolFamilies[tool]);
    super(
      catalog.info,
      {
        // For a scoped connection the SDK advertises the capabilities of the
        // admitted registrations, including whether there are any prompts.
        capabilities: families === undefined ? catalog.capabilities : {},
        instructions:
          families === undefined
            ? catalog.instructions
            : serverInstructions(true, advertisesTool),
        ...(options.maximumInputElements === undefined
          ? {}
          : { maxToolInputElements: options.maximumInputElements }),
      },
      undefined,
      delivery,
      options.compactPresentation,
      // The recorded output shape supplies the SDK's result codec.
      // Listings omit it (or serve its recorded compact form) and the
      // canonical runtime validates results.
      options.outputProfile === "compact" ? "recorded" : "off",
      // Scoped digests belong to the canonical runtime, which attaches them
      // before serving any tool or prompt that can report an identity.
      families === undefined
        ? (options.identity ?? catalog.identity)
        : undefined,
      families,
      recordedCompactTools,
      options.toolsListPageBudget,
    );
    this.canAdvertise = advertisesTool;
    // The runtime attaches the session ledger; until then nothing is retained.
    this.serveRetainedEvidence(undefined);
    for (const name of catalog.evidenceReferenceAlternatives)
      this.registerEvidenceReferenceAlternative(name);
    for (const tool of catalog.tools) {
      const { name, inputSchema, outputSchema, ...metadata } = tool;
      let binding: DeferredTool;
      const input: StandardSchemaWithJSON = {
        "~standard": {
          version: 1,
          vendor: "rea",
          jsonSchema: { input: () => inputSchema, output: () => inputSchema },
          validate: async (value) => {
            await this.ensureRuntime();
            const canonical = binding.registered.inputSchema;
            if (canonical === undefined || canonical === input)
              throw new Error(SERVER_START_FAILED);
            return canonical["~standard"].validate(value);
          },
        },
      };
      const advertisedOutputSchema =
        options.outputProfile === "compact"
          ? (catalog.compactOutputSchemas?.[name] ?? outputSchema)
          : outputSchema;
      const output: StandardSchemaWithJSON | undefined =
        advertisedOutputSchema === undefined
          ? undefined
          : {
              "~standard": {
                version: 1,
                vendor: "rea",
                jsonSchema: {
                  input: () => advertisedOutputSchema,
                  output: () => advertisedOutputSchema,
                },
                validate: async (value) => {
                  await this.ensureRuntime();
                  const canonical = binding.registered.outputSchema;
                  if (canonical === undefined || canonical === output)
                    throw new Error(SERVER_START_FAILED);
                  return canonical["~standard"].validate(value);
                },
              },
            };
      const registered = super.bindTool(
        name,
        {
          ...metadata,
          inputSchema: input,
          ...(output === undefined ? {} : { outputSchema: output }),
        } as StandardToolRegistration,
        (async (args, ctx) => {
          await this.ensureRuntime();
          ctx.mcpReq.signal.throwIfAborted();
          if (binding.callback === undefined)
            throw new Error(SERVER_START_FAILED);
          return binding.callback(args, ctx);
        }) as InputCallback,
      );
      if (!advertisesTool(name)) registered.disable();
      binding = {
        registered,
        input: inputSchema,
        output: advertisedOutputSchema,
      };
      this.tools.set(name, binding);
    }
    const completion = {
      complete: async (
        ...args: Parameters<
          NonNullable<typeof this.promptCompletion>["complete"]
        >
      ) => {
        await this.ensureRuntime();
        currentMcpRequestSignal()?.throwIfAborted();
        if (this.promptCompletion === undefined)
          throw new Error(SERVER_START_FAILED);
        return this.promptCompletion.complete(...args);
      },
    };
    for (const prompt of catalog.prompts) {
      const { name, parameters, title, description } = prompt;
      if (families !== undefined) {
        const required = catalog.promptRequirements[name];
        if (required === undefined) throw new Error(SERVER_START_FAILED);
        if (!required.every(advertisesTool)) continue;
      }
      let binding: DeferredPrompt;
      const argsSchema = promptArgumentsSchema(
        { arguments: parameters },
        completion,
      );
      const registered = super.registerCanonicalPrompt(
        name,
        {
          ...(title === undefined ? {} : { title }),
          ...(description === undefined ? {} : { description }),
          argsSchema,
        },
        async (args, ctx) => {
          await this.ensureRuntime();
          ctx.mcpReq.signal.throwIfAborted();
          if (binding.callback === undefined)
            throw new Error(SERVER_START_FAILED);
          return binding.callback(args, ctx);
        },
      );
      binding = { registered };
      this.prompts.set(name, binding);
    }
  }

  override advertisesTool(name: string): boolean {
    return this.canAdvertise(name);
  }

  ensureRuntime(): Promise<void> {
    if (this.closing)
      return Promise.reject(new Error("MCP connection is closed"));
    this.loading ??= Promise.resolve()
      .then(() => this.initialize(this, this.startup.signal))
      .catch(() => {
        throw new Error(SERVER_START_FAILED);
      });
    return this.loading;
  }

  /** Register an awaitable cleanup capability before runtime startup can fail. */
  ownRuntimeCleanup(close: () => Promise<void>): void {
    this.runtimeCleanup = close;
  }

  /** Materialize canonical registrations and close hooks into this server. */
  materialize(build: () => void): void {
    this.materializing = true;
    try {
      build();
      if (this.tools.size !== 0 || this.prompts.size !== 0)
        throw new Error("MCP catalog does not match runtime registrations");
    } finally {
      this.materializing = false;
    }
  }

  closeRuntimeHooks(): Promise<void> {
    return this.closeRegisteredHooks();
  }

  /**
   * Recorded tools already list their presented description, or its absence;
   * keep it rather than project every canonical input schema when the
   * runtime materializes, so discovery and the loaded listing agree.
   */
  protected override describeTool(
    name: string,
    advertised: () => string | undefined,
  ): { description?: string } {
    const binding = this.tools.get(name);
    if (this.materializing && binding !== undefined) {
      const recorded = binding.registered.description;
      return recorded === undefined ? {} : { description: recorded };
    }
    return super.describeTool(name, advertised);
  }

  protected override bindTool(
    name: string,
    config: ToolConfig,
    callback: ToolCallback<StandardSchemaWithJSON | undefined>,
  ): RegisteredTool {
    const binding = this.tools.get(name);
    if (
      !this.materializing ||
      binding === undefined ||
      config.inputSchema === undefined ||
      (config.outputSchema === undefined) !== (binding.output === undefined)
    )
      throw new Error("Unexpected MCP runtime registration");
    const canonical = callback as InputCallback;
    const guarded: InputCallback = async (args, ctx) => {
      ctx.mcpReq.signal.throwIfAborted();
      await this.ensureRuntime();
      ctx.mcpReq.signal.throwIfAborted();
      return canonical(args, ctx);
    };
    binding.callback = guarded;
    const { inputSchema: _input, outputSchema: _output, ...metadata } = config;
    binding.registered.update({
      ...metadata,
      paramsSchema: recordedProjection(config.inputSchema, binding.input),
      ...(config.outputSchema === undefined || binding.output === undefined
        ? {}
        : {
            outputSchema: recordedProjection(
              config.outputSchema,
              binding.output,
            ),
          }),
      callback: guarded,
    });
    this.tools.delete(name);
    return binding.registered;
  }

  override registerCanonicalPrompt<Args extends StandardSchemaWithJSON>(
    name: string,
    config: { title?: string; description?: string; argsSchema: Args },
    callback: PromptCallback<Args>,
  ): RegisteredPrompt {
    const binding = this.prompts.get(name);
    if (!this.materializing || binding === undefined)
      throw new Error("Unexpected MCP runtime prompt");
    const canonical = callback as PromptCallback<StandardSchemaWithJSON>;
    binding.callback = async (args, ctx) => {
      ctx.mcpReq.signal.throwIfAborted();
      await this.ensureRuntime();
      ctx.mcpReq.signal.throwIfAborted();
      return canonical(args, ctx);
    };
    binding.registered.update<StandardSchemaWithJSON>({
      ...config,
      callback: binding.callback,
    });
    this.prompts.delete(name);
    return binding.registered;
  }

  override bindPromptCompletion(
    completion: PromptCompletionSource,
  ): PromptCompletionSource {
    return super.bindPromptCompletion({
      complete: async (...args) => {
        await this.ensureRuntime();
        currentMcpRequestSignal()?.throwIfAborted();
        return completion.complete(...args);
      },
    });
  }

  override sendToolListChanged(): void {
    if (!this.materializing) super.sendToolListChanged();
  }
  override sendPromptListChanged(): void {
    if (!this.materializing) super.sendPromptListChanged();
  }

  override close(): Promise<void> {
    this.closing = true;
    if (!this.startup.signal.aborted)
      this.startup.abort(OwnerCancellation.ownerClosed);
    this.closeAttempt ??= Promise.resolve()
      .then(() => this.finishClose())
      .catch((cause) => {
        this.closeAttempt = undefined;
        throw cause;
      });
    return this.closeAttempt;
  }

  private async finishClose(): Promise<void> {
    const errors: unknown[] = [];
    if (!this.protocolClosed) {
      try {
        await this.closeProtocol();
        this.protocolClosed = true;
      } catch (cause) {
        errors.push(cause);
      }
    }
    await this.loading?.catch(() => undefined);
    if (!this.runtimeClosed && this.runtimeCleanup !== undefined) {
      try {
        await this.runtimeCleanup();
        this.runtimeClosed = true;
      } catch (cause) {
        errors.push(cause);
      }
    }
    if (errors.length > 0)
      throw new AggregateError(errors, "MCP runtime cleanup failed");
  }
}
