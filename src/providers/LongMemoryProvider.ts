import type {
  MemoryIngestInput,
  MemoryProvider,
  MemoryRecallInput,
} from "../ports/MemoryProvider.js";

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

export class LongMemoryProvider implements MemoryProvider {
  readonly #options: LongMemoryProviderOptions;
  #instance: Promise<LongMemoryInstance> | undefined;

  constructor(options: LongMemoryProviderOptions = {}) {
    this.#options = options;
  }

  #load(): Promise<LongMemoryInstance> {
    if (this.#instance === undefined) {
      this.#instance = import("longmemory").then(async ({ createMemory }) => {
        const memory = await createMemory({ ...this.#options });
        return memory as LongMemoryInstance;
      });
      this.#instance.catch(() => {
        this.#instance = undefined;
      });
    }
    return this.#instance;
  }

  async ingest(input: MemoryIngestInput): Promise<void> {
    const memory = await this.#load();
    await memory.ingest({ user_id: input.user_id, text: input.text });
  }

  async recall(input: MemoryRecallInput): Promise<unknown> {
    const memory = await this.#load();
    return memory.recall({ text: input.text, mode: input.mode ?? "strict" });
  }

  async close(): Promise<void> {
    const pending = this.#instance;
    this.#instance = undefined;
    const memory = await pending?.catch(() => undefined);
    await memory?.close();
  }
}

export const createLongMemoryProvider = (
  options: LongMemoryProviderOptions = {},
): LongMemoryProvider => new LongMemoryProvider(options);
