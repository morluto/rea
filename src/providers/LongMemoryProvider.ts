import type { AnalysisError } from "../domain/analysisErrorBase.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
} from "../domain/analysisErrorCore.js";
import {
  jsonValueValidationIssue,
  type JsonValue,
} from "../domain/jsonValue.js";
import { ProviderAdapterError } from "../domain/providerAdapterError.js";
import { err, ok, type Result } from "../domain/result.js";
import { RetryableClose } from "../kernel/RetryableClose.js";
import {
  classifyProviderFailure,
  type ProviderFailureDialect,
} from "./classifyProviderFailure.js";
import type {
  MemoryIngestInput,
  MemoryIngestResult,
  MemoryProvider,
  MemoryRecallInput,
  MemoryRecallResult,
} from "../ports/MemoryProvider.js";

const PROVIDER_ID = "longmemory";
const INGEST_OPERATION = "memory_ingest";
const RECALL_OPERATION = "memory_recall";

export interface LongMemoryProviderOptions {
  readonly store?: "sqlite";
  readonly db_path?: string;
  readonly tenant_id?: string;
  readonly user_id?: string;
}

interface LongMemoryInstance {
  ingest(input: {
    readonly user_id: string;
    readonly text: string;
  }): Promise<unknown>;
  recall(input: {
    readonly text: string;
    readonly mode: "strict";
  }): Promise<unknown>;
  close(): Promise<void>;
}

const moduleNotFound = (cause: unknown): boolean => {
  const code = (cause as { readonly code?: unknown } | null)?.code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
};

const failureDialect = (operation: string): ProviderFailureDialect => ({
  providerId: PROVIDER_ID,
  operation,
  recognise: (cause) =>
    moduleNotFound(cause)
      ? new AnalysisCapabilityUnavailableError(
          PROVIDER_ID,
          operation,
          "the optional longmemory package is not installed",
          {
            cause,
            userMessage: "LongMemory is not installed.",
            remediationAction:
              "Install the optional longmemory package and retry.",
            retry: "change_first",
          },
        )
      : undefined,
  unclassified: (cause, { cause: _original, ...details }) =>
    new ProviderAdapterError(PROVIDER_ID, operation, {
      ...details,
      cause,
      userMessage: `LongMemory could not complete ${operation}.`,
      remediationAction: "Check the LongMemory configuration and retry.",
    }),
});

const parsedReply = (
  operation: string,
  reply: unknown,
): Result<JsonValue, AnalysisError> => {
  const issue = jsonValueValidationIssue(reply);
  if (issue !== undefined)
    return err(new AnalysisOutputError(operation, issue));
  return ok(reply as JsonValue);
};

const ingestResult = (
  reply: unknown,
): Result<MemoryIngestResult, AnalysisError> => {
  const parsed = parsedReply(INGEST_OPERATION, reply);
  return parsed.ok ? ok({ reply: parsed.value }) : parsed;
};

const recallResult = (
  reply: unknown,
): Result<MemoryRecallResult, AnalysisError> => {
  const parsed = parsedReply(RECALL_OPERATION, reply);
  if (!parsed.ok) return parsed;
  if (
    typeof parsed.value !== "object" ||
    parsed.value === null ||
    Array.isArray(parsed.value) ||
    !Array.isArray(parsed.value.items)
  )
    return err(
      new AnalysisOutputError(
        RECALL_OPERATION,
        "recall reply does not contain an items array",
      ),
    );
  return ok({ reply: parsed.value });
};

export class LongMemoryProvider implements MemoryProvider {
  readonly #options: LongMemoryProviderOptions;
  readonly #closeAttempt = new RetryableClose();
  #instance: Promise<LongMemoryInstance> | undefined;

  constructor(options: LongMemoryProviderOptions = {}) {
    this.#options = options;
  }

  #load(operation: string): Promise<Result<LongMemoryInstance, AnalysisError>> {
    if (this.#instance === undefined) {
      this.#instance = import("longmemory").then(async ({ createMemory }) => {
        const memory = await createMemory({ ...this.#options });
        return memory as LongMemoryInstance;
      });
      this.#instance.catch(() => {
        this.#instance = undefined;
      });
    }
    return this.#instance.then(
      (instance) => ok(instance),
      (cause) => err(classifyProviderFailure(cause, failureDialect(operation))),
    );
  }

  async ingest(
    input: MemoryIngestInput,
  ): Promise<Result<MemoryIngestResult, AnalysisError>> {
    const loaded = await this.#load(INGEST_OPERATION);
    if (!loaded.ok) return loaded;
    try {
      const reply = await loaded.value.ingest({
        user_id: input.user_id,
        text: input.text,
      });
      return ingestResult(reply);
    } catch (cause) {
      return err(
        classifyProviderFailure(cause, failureDialect(INGEST_OPERATION)),
      );
    }
  }

  async recall(
    input: MemoryRecallInput,
  ): Promise<Result<MemoryRecallResult, AnalysisError>> {
    const loaded = await this.#load(RECALL_OPERATION);
    if (!loaded.ok) return loaded;
    try {
      const reply = await loaded.value.recall({
        text: input.text,
        mode: input.mode ?? "strict",
      });
      return recallResult(reply);
    } catch (cause) {
      return err(
        classifyProviderFailure(cause, failureDialect(RECALL_OPERATION)),
      );
    }
  }

  async close(): Promise<void> {
    const pending = this.#instance;
    if (pending === undefined) return;
    await this.#closeAttempt.run(async () => {
      const memory = await pending.catch(() => undefined);
      await memory?.close();
      if (this.#instance === pending) this.#instance = undefined;
    });
  }
}

export const createLongMemoryProvider = (
  options: LongMemoryProviderOptions = {},
): LongMemoryProvider => new LongMemoryProvider(options);
