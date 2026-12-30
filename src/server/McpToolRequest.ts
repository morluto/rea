import { AsyncLocalStorage } from "node:async_hooks";
import type { CallToolResult, RequestId } from "@modelcontextprotocol/server";

import type { AnalysisOperationPort } from "../ports/AnalysisProvider.js";
import type { BinarySessionPort } from "../application/binary/BinarySessionPort.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  cancelledBy,
  isAborted,
  type CallerAbort,
  type OwnerCancellation,
} from "../domain/analysisErrorCore.js";
import { err, ok, type Result } from "../domain/result.js";

import { callerAnalysisParameters } from "../application/AnalysisInput.js";
import { isDigest } from "../domain/digests.js";
import type { JsonValue } from "../domain/jsonValue.js";
import { fitsMcpInputLimit } from "./mcpRecoveryAdmission.js";
import type { ProjectedErrorEncoding } from "./ToolResultDelivery.js";
import type { EvidenceWriter } from "../application/investigation/InvestigationRecordPort.js";

export interface InFlightMcpRequest {
  readonly id: RequestId;
  toolRequest?: McpToolRequest;
  toolList?: {
    readonly cursor: string | undefined;
    readonly cancellation: AbortController;
  };
  completion?: AbortController;
  replySettling: boolean;
}

const currentRequest = new AsyncLocalStorage<InFlightMcpRequest>();

export class McpToolRequest {
  readonly cancellation = new AbortController();
  readonly knownMetadata?: { readonly digest: string; retainedId?: string };
  deliverInputRefusal?: () => Promise<CallToolResult>;
  projectedErrorEncoding?: ProjectedErrorEncoding | undefined;
  readonly #parameterSelections = new WeakMap<
    object,
    {
      readonly tool: string;
      readonly select: ReturnType<typeof callerAnalysisParameters>;
    }
  >();
  deliverySelection?: {
    readonly detail: unknown;
    readonly pageable: boolean;
    readonly isViewReaderEnabled?: () => boolean;
    readonly record?: EvidenceWriter["recordEvidence"] | undefined;
  };
  #handlerStarted = false;
  #pendingInput: unknown;
  #finishHandler: () => void = () => undefined;
  readonly #handlerDone = new Promise<void>((resolve) => {
    this.#finishHandler = resolve;
  });
  #publicationStarted = false;
  #finishPublication: () => void = () => undefined;
  readonly #publicationDone = new Promise<void>((resolve) => {
    this.#finishPublication = resolve;
  });
  readonly #admissions = new Map<
    BinarySessionPort,
    Promise<Result<AnalysisOperationPort, AnalysisError>>
  >();

  constructor(
    readonly id: RequestId,
    readonly tool: string,
    knownMetadataDigest?: unknown,
    arguments_?: unknown,
  ) {
    this.#pendingInput = arguments_;
    if (isDigest(knownMetadataDigest))
      this.knownMetadata = { digest: knownMetadataDigest };
  }

  captureCallerParameters(tool: string, input: unknown, parsed: unknown): void {
    if (parsed !== null && typeof parsed === "object")
      this.#parameterSelections.set(parsed, {
        tool,
        select: callerAnalysisParameters(input),
      });
  }

  callerParameters(
    tool: string,
    parsed: unknown,
    parameters: Readonly<Record<string, JsonValue>>,
  ): Readonly<Record<string, JsonValue>> {
    const selection =
      parsed !== null && typeof parsed === "object"
        ? this.#parameterSelections.get(parsed)
        : undefined;
    return (
      selection?.tool === tool ? selection.select(parameters) : parameters
    ) as Readonly<Record<string, JsonValue>>;
  }

  withCancellation(signal: AbortSignal | undefined): AbortSignal {
    return signal === undefined
      ? this.cancellation.signal
      : AbortSignal.any([signal, this.cancellation.signal]);
  }

  exceededInputLimit(maximum: number): boolean {
    return (
      this.#pendingInput !== undefined &&
      !fitsMcpInputLimit(this.#pendingInput, maximum)
    );
  }

  beginHandler(): void {
    this.#pendingInput = undefined;
    this.#handlerStarted = true;
  }

  finishHandler(): void {
    this.#finishHandler();
  }

  beginPublication(): void {
    this.#publicationStarted = true;
  }

  finishPublication(): void {
    this.#pendingInput = undefined;
    this.#finishPublication();
  }

  cancel(reason: CallerAbort | OwnerCancellation): void {
    this.#pendingInput = undefined;
    this.cancellation.abort(reason);
    if (!this.#publicationStarted) this.#finishPublication();
  }

  get holdsAdmission(): boolean {
    return this.#admissions.size > 0;
  }

  admit<Value>(
    session: BinarySessionPort,
    operationName: string,
    signal: AbortSignal | undefined,
    operation: (analysis: AnalysisOperationPort) => Promise<Value>,
  ): Promise<Result<Value, AnalysisError>> {
    const existing = this.#admissions.get(session);
    if (existing !== undefined)
      return existing.then(async (binding) => {
        if (!binding.ok) return binding;
        const cancellation = isAborted(signal)
          ? signal
          : this.cancellation.signal;
        if (isAborted(cancellation))
          return err(cancelledBy(operationName, cancellation));
        return ok(await operation(binding.value));
      });

    let resolveBinding!: (
      value: Result<AnalysisOperationPort, AnalysisError>,
    ) => void;
    let rejectBinding!: (cause: unknown) => void;
    const binding = new Promise<Result<AnalysisOperationPort, AnalysisError>>(
      (resolve, reject) => {
        resolveBinding = resolve;
        rejectBinding = reject;
      },
    );
    void binding.catch(() => undefined);
    this.#admissions.set(session, binding);
    let resolveResult!: (value: Result<Value, AnalysisError>) => void;
    let rejectResult!: (cause: unknown) => void;
    const result = new Promise<Result<Value, AnalysisError>>(
      (resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      },
    );
    const failed = (cause: unknown): void => {
      this.#admissions.delete(session);
      rejectBinding(cause);
      rejectResult(cause);
    };
    let held: Promise<Result<Value, AnalysisError>>;
    try {
      held = session.withAdmittedAnalysis(
        operationName,
        this.withCancellation(signal),
        async (analysis) => {
          resolveBinding(ok(analysis));
          try {
            const value = await operation(analysis);
            resolveResult(ok(value));
            await this.#settlePublication();
            return value;
          } catch (cause: unknown) {
            rejectResult(cause);
            await this.#settlePublication();
            throw cause;
          }
        },
      );
    } catch (cause: unknown) {
      failed(cause);
      return result;
    }
    void held.then((completed) => {
      this.#admissions.delete(session);
      if (!completed.ok) {
        resolveBinding(completed);
        resolveResult(completed);
      }
    }, failed);
    return result;
  }

  async #settlePublication(): Promise<void> {
    if (this.#handlerStarted) await this.#handlerDone;
    await this.#publicationDone;
  }
}

export const currentMcpRequest = (): InFlightMcpRequest | undefined =>
  currentRequest.getStore();

export const currentMcpToolRequest = (): McpToolRequest | undefined =>
  currentMcpRequest()?.toolRequest;

export const runMcpRequest = <Value>(
  owner: InFlightMcpRequest,
  operation: () => Value,
): Value => currentRequest.run(owner, operation);

export const runMcpToolRequest = <Value>(
  request: McpToolRequest,
  operation: () => Value,
): Value =>
  runMcpRequest(
    { id: request.id, toolRequest: request, replySettling: false },
    operation,
  );
