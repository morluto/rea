import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  cancelledBy,
  isAborted,
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
  AnalysisProtocolError,
  measuredResourceConstraint,
} from "../domain/analysisErrorCore.js";
import type { AppConfig } from "../config/types.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  createAnalysisExecution,
  type AnalysisClient,
  type AnalysisOperation,
  type ExecutionOptions,
} from "../ports/AnalysisProvider.js";
import { AnalysisError } from "../domain/analysisErrorBase.js";
import type { AnalysisProfileCommitment } from "../domain/analysisProfile.js";
import type { BinaryTarget } from "../domain/binaryTargetTypes.js";
import { createEvidence } from "../domain/evidence.js";
import { ownedJsonValueSchema, type JsonValue } from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { ProviderCleanupError } from "../domain/providerCleanupError.js";
import { err, ok, type Result } from "../domain/result.js";
import type { BinaryNinjaConfiguration } from "./BinaryNinjaConfiguration.js";
import type {
  BinaryNinjaMcpConnection,
  BinaryNinjaToolReply,
} from "./BinaryNinjaMcpConnection.js";
import {
  BINARY_NINJA_MEMORY_READ_LIMIT,
  BinaryNinjaOperationRunner,
} from "./BinaryNinjaOperationRunner.js";
import { drainBinaryNinjaPages } from "./BinaryNinjaPaging.js";
import {
  BINARY_NINJA_LIMITATIONS,
  BINARY_NINJA_OPERATIONS,
  BINARY_NINJA_PROVIDER_IDENTITY,
  type BinaryNinjaOperation,
} from "./BinaryNinjaProviderCapabilities.js";
import {
  binaryNinjaActiveViewSchema,
  binaryNinjaAnalysisStatusSchema,
  parseBinaryNinjaMemoryRead,
  binaryNinjaViewSchema,
  binaryNinjaSetActiveSchema,
  parseBinaryNinjaDocument,
  parseBinaryNinjaTable,
  sameBinaryNinjaHostPath,
  type BinaryNinjaTableTool,
  type BinaryNinjaView,
} from "./BinaryNinjaProtocolValues.js";

const BINARY_NINJA_REQUIRED_TOOLS = [
  "bn_open_item_list",
  "bn_binary_view_list",
  "bn_binary_view_get_active",
  "bn_binary_view_set_active",
  "bn_analysis_status",
  "bn_memory_read",
  "bn_function_list",
  "bn_function_search",
  "bn_function_info",
  "bn_function_decompile",
  "bn_function_disassembly",
  "bn_function_callers",
  "bn_function_callees",
  "bn_function_basic_blocks",
  "bn_string_list",
  "bn_data_xrefs_to",
  "bn_symbol_list",
  "bn_symbol_list_at",
] as const;

const operationSet: ReadonlySet<string> = new Set(BINARY_NINJA_OPERATIONS);
const isBinaryNinjaOperation = (
  operation: string,
): operation is BinaryNinjaOperation => operationSet.has(operation);

interface BinaryNinjaBinding {
  readonly openItem: string;
  readonly path: string;
  readonly analysis: BinaryNinjaView;
  readonly raw: string;
}

interface FailureContext {
  readonly parameters: Readonly<Record<string, JsonValue>>;
  runner?: BinaryNinjaOperationRunner;
  before?: JsonValue;
  after?: JsonValue;
}

const RECOVERY =
  "Open the selected target in the Binary Ninja GUI, start Plugins > MCP > Start Server, and check REA_BINARY_NINJA_MCP_CONFIG; see docs/providers/binary-ninja.md.";

export class BinaryNinjaSessionClient implements AnalysisClient {
  #tail: Promise<void> = Promise.resolve();
  #binding: BinaryNinjaBinding | undefined;
  #previousActiveView: string | null | undefined;
  #confirmedSelection: string | undefined;
  #pendingSelection: string | undefined;
  #closed = false;
  #closing = false;
  #closePromise: Promise<Result<null, AnalysisError>> | undefined;

  constructor(
    private readonly config: BinaryNinjaConfiguration,
    private readonly target: BinaryTarget,
    private readonly connection: BinaryNinjaMcpConnection,
    private readonly profile?: AnalysisProfileCommitment,
    private readonly regexOptions: Partial<
      Pick<AppConfig, "regexMatchingDeadline" | "regexWorkerHeapRequest">
    > = {},
  ) {}

  execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ) {
    const call = this.#tail.then(() =>
      this.#execute(operation, parameters, options),
    );
    this.#tail = call.then(
      () => undefined,
      () => undefined,
    );
    return call;
  }

  #executionRefusal(
    operation: AnalysisOperation,
    signal: AbortSignal | undefined,
  ) {
    if (this.#closed || this.#closing)
      return new AnalysisProtocolError(
        "Binary Ninja session is closing or closed; reopen the target.",
      );
    return isAborted(signal) ? cancelledBy(operation, signal) : undefined;
  }

  async #execute(
    operation: AnalysisOperation,
    parameters: Readonly<Record<string, JsonValue>>,
    options?: ExecutionOptions,
  ): Promise<
    Result<ReturnType<typeof createAnalysisExecution>, AnalysisError>
  > {
    const signal = options?.signal;
    const refusal = this.#executionRefusal(operation, signal);
    if (refusal !== undefined) return err(refusal);
    if (operation !== "health" && !isBinaryNinjaOperation(operation))
      return err(
        new AnalysisCapabilityUnavailableError(
          BINARY_NINJA_PROVIDER_IDENTITY.id,
          operation,
          "This integration admits read-only analysis operations only.",
        ),
      );
    if (operation !== "health") {
      const { parseBinaryNinjaInput } = await import("./BinaryNinjaInput.js");
      const interrupted = this.#executionRefusal(operation, signal);
      if (interrupted !== undefined) return err(interrupted);
      const parsed = parseBinaryNinjaInput(operation, parameters, this.target);
      if (!parsed.ok) return parsed;
      parameters = parsed.value;
    }
    const context: FailureContext = { parameters };
    try {
      await this.#start(operation, options);
      const before = await this.#select(options);
      context.before = before;
      if (isAborted(signal)) throw cancelledBy(operation, signal);
      if (operation === "health") return ok(this.#health(before));
      const runner = this.#runner(options);
      context.runner = runner;
      const outcome = await runner
        .run(operation, parameters)
        .then(ok, (cause: unknown) => {
          if (cause instanceof AnalysisInputError) return err(cause);
          throw cause;
        });
      const after = await this.#verifyStillSelected(options);
      context.after = after;
      if (isAborted(signal)) throw cancelledBy(operation, signal);
      if (!outcome.ok) return outcome;
      return ok(
        createAnalysisExecution(outcome.value, BINARY_NINJA_PROVIDER_IDENTITY, {
          rawResult: {
            upstream: this.connection.serverInfo(),
            view_before: before,
            view_after: after,
            observations: ownedJsonValueSchema.parse(runner.raw),
          },
          limitations: [...BINARY_NINJA_LIMITATIONS, ...runner.limitations],
          sessionLimitations: BINARY_NINJA_LIMITATIONS,
          ...(runner.relationshipCoverage === undefined
            ? {}
            : { relationshipCoverage: runner.relationshipCoverage }),
          ...(runner.referencesTruncated === undefined
            ? {}
            : { referencesTruncated: runner.referencesTruncated }),
          locations: [
            { kind: "artifact-path", path: this.target.path },
            ...runner.locations,
          ],
          ...(this.profile === undefined
            ? {}
            : { analysisProfile: this.profile }),
        }),
      );
    } catch (cause: unknown) {
      const providerId = BINARY_NINJA_PROVIDER_IDENTITY.id;
      const failure = classifyProviderFailure(cause, {
        providerId,
        operation,
        attribute: (typed) =>
          typed instanceof ProviderAdapterError &&
          typed.operation === "transport"
            ? new ProviderAdapterError(providerId, operation, {
                cause: typed,
                diagnostics: typed.diagnostics,
              })
            : typed,
        recognise: (raw) =>
          raw instanceof z.ZodError
            ? new AnalysisOutputError(
                operation,
                "Binary Ninja MCP returned malformed or unsupported producer data: " +
                  raw.issues
                    .map(
                      (issue) =>
                        (issue.path.join(".") || "$") + ": " + issue.message,
                    )
                    .join("; "),
                { cause: raw },
              )
            : undefined,
        unclassified: (raw, details) =>
          new ProviderAdapterError(providerId, operation, {
            ...details,
            cause: raw,
            diagnostics: {
              reason:
                raw instanceof Error ? raw.message : "Unknown upstream failure",
              recovery: RECOVERY,
            },
          }),
      });
      return err(this.#retainFailureEvidence(operation, failure, context));
    }
  }

  #runner(options: ExecutionOptions | undefined): BinaryNinjaOperationRunner {
    const binding = this.#requireBinding();
    return new BinaryNinjaOperationRunner(this.connection, {
      admittedDocument: this.target.path,
      architecture: binding.analysis.architecture,
      ...this.regexOptions,
      signal: options?.signal,
      selectorOrigin: options?.selectorOrigin,
    });
  }

  #health(view: JsonValue) {
    const binding = this.#requireBinding();
    return createAnalysisExecution(
      {
        ready: true,
        upstream: this.connection.serverInfo(),
        open_item: binding.openItem,
        path: binding.path,
        view,
        lifecycle: [{ open_item: binding.openItem, raw_view: binding.raw }],
      },
      BINARY_NINJA_PROVIDER_IDENTITY,
      {
        limitations: BINARY_NINJA_LIMITATIONS,
        sessionLimitations: BINARY_NINJA_LIMITATIONS,
        ...(this.profile === undefined
          ? {}
          : { analysisProfile: this.profile }),
      },
    );
  }

  #requireBinding(): BinaryNinjaBinding {
    if (this.#binding === undefined)
      throw new AnalysisProtocolError(
        "Binary Ninja session has no verified target binding.",
      );
    return this.#binding;
  }

  #retainFailureEvidence(
    operation: string,
    failure: AnalysisError,
    { parameters, runner, before, after }: FailureContext,
  ): AnalysisError {
    if (runner !== undefined && runner.raw.length > 0 && before !== undefined) {
      const observations = ownedJsonValueSchema.parse(runner.raw);
      failure.retainPartialObservation(
        createEvidence(this.target, BINARY_NINJA_PROVIDER_IDENTITY, {
          predicateType: "analysis-observation",
          operation,
          parameters,
          result: {
            status: "partial",
            failed_operation: operation,
            observations,
            view_before: before,
            target_binding:
              after === undefined
                ? {
                    status: "not_verified",
                    reason: "The post-operation view check did not complete.",
                  }
                : { status: "verified" },
          },
          rawResult: {
            upstream: this.connection.serverInfo(),
            observations,
            view_before: before,
            ...(after === undefined ? {} : { view_after: after }),
          },
          confidence: "observed",
          authority: "external-service",
          limitations: [
            ...BINARY_NINJA_LIMITATIONS,
            ...runner.limitations,
            "The requested Binary Ninja operation failed after these completed replies; the partial Evidence does not establish a complete result.",
          ],
          locations: [
            { kind: "artifact-path", path: this.target.path },
            ...runner.locations,
          ],
          ...(this.profile === undefined
            ? {}
            : { analysisProfile: this.profile }),
        }),
      );
    }
    return failure;
  }

  async #start(operation: string, options?: ExecutionOptions): Promise<void> {
    try {
      if (!this.connection.connected) this.#binding = undefined;
      if (this.#binding === undefined) await this.#connect(options?.signal);
      await this.#bind(options?.signal);
    } catch (cause: unknown) {
      this.#binding = undefined;
      if (
        cause instanceof ProviderAdapterError &&
        cause.operation === "initialize"
      )
        throw new ProviderAdapterError(cause.providerId, operation, {
          cause,
          ...(cause.userMessage === undefined
            ? {}
            : { userMessage: cause.userMessage }),
          diagnostics: {
            ...cause.diagnostics,
            startup_operation: "initialize",
          },
        });
      throw cause;
    }
  }

  async #call(
    tool: string,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<BinaryNinjaToolReply> {
    if (isAborted(signal)) throw cancelledBy(tool, signal);
    return this.connection.call(tool, args, signal);
  }

  async #table(
    tool: BinaryNinjaTableTool,
    signal?: AbortSignal,
  ): Promise<Record<string, string>[]> {
    const rows: Record<string, string>[] = [];
    await drainBinaryNinjaPages(
      tool,
      async (offset, limit) => {
        const reply = await this.#call(tool, { offset, limit }, signal);
        return parseBinaryNinjaDocument(reply.text ?? "", tool);
      },
      (document) => {
        rows.push(...parseBinaryNinjaTable(document, tool));
      },
    );
    return rows;
  }

  async #setActive(handle: string, signal?: AbortSignal) {
    if (isAborted(signal))
      throw cancelledBy("bn_binary_view_set_active", signal);
    this.#pendingSelection = handle;
    const reply = await this.connection.call(
      "bn_binary_view_set_active",
      { binaryView: handle },
      signal,
    );
    const selected = binaryNinjaSetActiveSchema.parse(reply.structured);
    const binaryView = binaryNinjaViewSchema.parse(selected.binaryView);
    if (binaryView.handle !== handle)
      throw new AnalysisProtocolError(
        "Binary Ninja activated a different BinaryView than requested.",
      );
    this.#confirmSelection(handle);
    return { binaryView, source: selected.binaryView };
  }

  async #activeView(signal?: AbortSignal) {
    return binaryNinjaActiveViewSchema.parse(
      (await this.#call("bn_binary_view_get_active", {}, signal)).structured,
    ).binaryView;
  }

  #selectedBySession(handle: string) {
    return (
      handle === this.#confirmedSelection || handle === this.#pendingSelection
    );
  }

  #confirmSelection(handle: string | undefined) {
    this.#confirmedSelection = handle;
    this.#pendingSelection = undefined;
  }

  async #restoreSelection(previous: string, expected?: string) {
    try {
      const current = (await this.#activeView())?.handle;
      if (current === undefined || !this.#selectedBySession(current)) return;
      this.#confirmSelection(current);
      if (
        current === previous ||
        (expected !== undefined && current !== expected)
      )
        return;
      await this.#setActive(previous);
    } catch {}
  }

  async #verifyOpenItem(signal?: AbortSignal) {
    const binding = this.#requireBinding();
    const item = await this.#openItem("verify_target", signal);
    if (
      item.openItem !== binding.openItem ||
      !sameBinaryNinjaHostPath(item.path, binding.path)
    )
      throw new AnalysisProtocolError(
        "The open Binary Ninja file changed. Retry to discover the new views.",
      );
  }

  async #openItem(phase: "initialize" | "verify_target", signal?: AbortSignal) {
    const items = (await this.#table("bn_open_item_list", signal)).filter(
      (row) =>
        row.kind === "file" &&
        (sameBinaryNinjaHostPath(row.path ?? "", this.target.path) ||
          (this.target.sourcePath !== undefined &&
            sameBinaryNinjaHostPath(row.path ?? "", this.target.sourcePath))),
    );
    if (items.length !== 1)
      throw new ProviderAdapterError(BINARY_NINJA_PROVIDER_IDENTITY.id, phase, {
        userMessage:
          items.length === 0
            ? `The selected target ${this.target.path} is not open in Binary Ninja. Open that file in the GUI and wait for analysis, then retry.`
            : `The selected target ${this.target.path} is open more than once in Binary Ninja. Close the duplicate tabs, then retry.`,
        diagnostics: {
          reason:
            items.length === 0 ? "target_not_open" : "target_open_ambiguous",
          matching_open_items: items.length,
          recovery: RECOVERY,
        },
      });
    const item = items[0];
    if (!item?.openItem || !item.path)
      throw new AnalysisProtocolError(
        "Binary Ninja did not identify the selected file.",
      );
    return { openItem: item.openItem, path: item.path };
  }

  async #connect(signal?: AbortSignal): Promise<void> {
    const tools = new Set(await this.connection.connect(signal));
    const missing = BINARY_NINJA_REQUIRED_TOOLS.filter(
      (name) => !tools.has(name),
    );
    if (missing.length > 0) {
      const summary = `The Binary Ninja MCP server is missing built-in tools: ${missing.join(", ")}. REA requires the built-in GUI MCP server of Binary Ninja 6.0 or later; see docs/providers/binary-ninja.md.`;
      throw new ProviderAdapterError(
        BINARY_NINJA_PROVIDER_IDENTITY.id,
        "initialize",
        {
          userMessage: summary,
          diagnostics: {
            reason: summary,
            missing_tools: [...missing],
            recovery: RECOVERY,
          },
        },
      );
    }
  }

  async #targetViews(openItem: string, signal?: AbortSignal) {
    const inventory = await this.#table("bn_binary_view_list", signal);
    const views = inventory.filter((row) => row.openItem === openItem);
    const [raw, extraRaw] = views.filter((row) => row.viewType === "Raw");
    const [analysis, extraAnalysis] = views.filter(
      (row) => row.recommended === "true" && row.viewType !== "Raw",
    );
    if (
      !raw?.binaryView ||
      extraRaw !== undefined ||
      !analysis?.binaryView ||
      !analysis.viewType ||
      extraAnalysis !== undefined ||
      raw.binaryView === analysis.binaryView
    )
      throw new AnalysisProtocolError(
        "Binary Ninja did not report one recommended analysis view and a Raw view for the selected file.",
      );
    const active = inventory.find((row) => row.active === "true")?.binaryView;
    const previous = this.#previousActiveView;
    return {
      raw: raw.binaryView,
      analysis: analysis.binaryView,
      viewType: analysis.viewType,
      active,
      previousOpen:
        previous == null ||
        inventory.some((row) => row.binaryView === previous),
    };
  }

  async #bind(signal?: AbortSignal) {
    const bound = this.#binding;
    const item = await this.#openItem(
      bound === undefined ? "initialize" : "verify_target",
      signal,
    );
    const views = await this.#targetViews(item.openItem, signal);
    const capturePrevious =
      this.#previousActiveView === undefined || !views.previousOpen;
    const active =
      capturePrevious || (bound === undefined && !views.active)
        ? ((await this.#activeView(signal))?.handle ?? null)
        : views.active;
    if (active !== undefined) {
      if (
        !capturePrevious &&
        active !== null &&
        this.#selectedBySession(active)
      )
        this.#confirmSelection(active);
      else {
        this.#previousActiveView = active;
        this.#confirmSelection(undefined);
      }
    }
    if (
      bound !== undefined &&
      item.openItem === bound.openItem &&
      sameBinaryNinjaHostPath(item.path, bound.path) &&
      views.raw === bound.raw &&
      views.analysis === bound.analysis.handle &&
      views.viewType === bound.analysis.viewType
    )
      return;
    const selected = await this.#setActive(views.analysis, signal);
    if (
      selected.binaryView.openItem !== item.openItem ||
      selected.binaryView.viewType !== views.viewType
    )
      throw new AnalysisProtocolError(
        "Binary Ninja selected an analysis view inconsistent with the open file inventory.",
      );
    this.#binding = {
      openItem: item.openItem,
      path: item.path,
      analysis: selected.binaryView,
      raw: views.raw,
    };
  }

  async #verifyTargetBytes(signal?: AbortSignal) {
    const binding = this.#requireBinding();
    if (isAborted(signal))
      throw cancelledBy("bn_binary_view_set_active", signal);
    try {
      const rawView = (await this.#setActive(binding.raw, signal)).binaryView;
      if (rawView.openItem !== binding.openItem || rawView.viewType !== "Raw")
        throw new AnalysisProtocolError(
          "Binary Ninja selected a Raw view inconsistent with the open file inventory.",
        );
      const digest = await this.#rawDigest(rawView, signal);
      if (digest !== this.target.sha256.toLowerCase())
        throw new ProviderAdapterError(
          BINARY_NINJA_PROVIDER_IDENTITY.id,
          "verify_target",
          {
            userMessage: `The bytes Binary Ninja loaded for ${this.target.path} do not match the selected target. Reopen the current file in Binary Ninja, then retry.`,
            diagnostics: {
              reason: "target_digest_mismatch",
              expected_sha256: this.target.sha256.toLowerCase(),
              observed_sha256: digest,
              recovery: RECOVERY,
            },
          },
        );
      this.#requireSameView(await this.#activeView(signal), rawView);
      const selected = await this.#setActive(binding.analysis.handle, signal);
      this.#requireSameView(selected.binaryView, binding.analysis);
      return selected.source;
    } catch (cause: unknown) {
      this.#binding = undefined;
      await this.#restoreSelection(binding.analysis.handle, binding.raw);
      throw cause;
    }
  }

  async #rawDigest(
    view: BinaryNinjaView,
    signal?: AbortSignal,
  ): Promise<string> {
    const start = BigInt(view.start);
    const length = BigInt(view.end) - start;
    if (start !== 0n || length < 0n)
      throw new AnalysisProtocolError(
        "Binary Ninja reported a Raw view that does not start at file offset zero.",
      );
    if (length > BigInt(this.config.maxInputBytes))
      throw measuredResourceConstraint(
        "binary_ninja_identity",
        "file-size",
        `The attached input has ${length.toString()} bytes, above maxInputBytes ${String(this.config.maxInputBytes)}; REA cannot verify its identity within that bound.`,
        {
          max_input_bytes: this.config.maxInputBytes,
          required_value:
            length <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(length)
              : length.toString(),
        },
        {
          remediationAction:
            "Raise maxInputBytes in the file named by REA_BINARY_NINJA_MCP_CONFIG, then reopen the target.",
        },
      );
    const hash = createHash("sha256");
    for (let offset = 0n; offset < length;) {
      const chunk =
        length - offset > BigInt(BINARY_NINJA_MEMORY_READ_LIMIT)
          ? BINARY_NINJA_MEMORY_READ_LIMIT
          : Number(length - offset);
      const address = `0x${offset.toString(16)}`;
      const reply = await this.#call(
        "bn_memory_read",
        { address, length: chunk },
        signal,
      );
      hash.update(parseBinaryNinjaMemoryRead(reply.structured, address, chunk));
      offset += BigInt(chunk);
    }
    return hash.digest("hex");
  }

  async #select(options?: ExecutionOptions): Promise<JsonValue> {
    const selected = await this.#verifyTargetBytes(options?.signal);
    await this.#verifyAnalysisView(options?.signal);
    return selected;
  }

  async #verifyAnalysisView(signal?: AbortSignal): Promise<void> {
    const status = binaryNinjaAnalysisStatusSchema.parse(
      (await this.#call("bn_analysis_status", {}, signal)).structured,
    );
    if (status.analysis.state !== "IdleState")
      throw new AnalysisProtocolError(
        `Binary Ninja analysis is still running (${status.analysis.state}); retry after analysis completes.`,
      );
    this.#requireSameView(
      await this.#activeView(signal),
      this.#requireBinding().analysis,
    );
  }

  async #verifyStillSelected(options?: ExecutionOptions): Promise<JsonValue> {
    await this.#verifyOpenItem(options?.signal);
    await this.#verifyAnalysisView(options?.signal);
    return this.#verifyTargetBytes(options?.signal);
  }

  #requireSameView(view: BinaryNinjaView | null, bound: BinaryNinjaView): void {
    if (
      view === null ||
      view.handle !== bound.handle ||
      view.openItem !== bound.openItem ||
      view.viewType !== bound.viewType ||
      view.architecture !== bound.architecture ||
      view.platform !== bound.platform ||
      view.start !== bound.start ||
      view.end !== bound.end ||
      view.entryPoint !== bound.entryPoint
    )
      throw new AnalysisProtocolError(
        "The Binary Ninja view bound to this target changed during the REA session; reopen the target.",
      );
  }

  async close(): Promise<Result<null, AnalysisError>> {
    if (this.#closePromise !== undefined) return this.#closePromise;
    const closing = this.#closeOnce();
    const shared = closing.finally(() => {
      if (this.#closePromise === shared) this.#closePromise = undefined;
    });
    this.#closePromise = shared;
    return shared;
  }

  async #closeOnce(): Promise<Result<null, AnalysisError>> {
    this.#closing = true;
    await this.#tail;
    if (this.#closed) return ok(null);
    const previous = this.#previousActiveView;
    this.#previousActiveView = undefined;
    if (
      previous != null &&
      (this.#pendingSelection !== undefined ||
        previous !== this.#confirmedSelection)
    )
      await this.#restoreSelection(previous);
    try {
      await this.connection.close();
      this.#closed = true;
      return ok(null);
    } catch (cause: unknown) {
      return err(
        new ProviderCleanupError(
          BINARY_NINJA_PROVIDER_IDENTITY.id,
          ["Binary Ninja MCP connection"],
          {
            reason:
              cause instanceof Error
                ? cause.message
                : "The Binary Ninja MCP connection did not close.",
          },
          { cause },
        ),
      );
    }
  }
}
