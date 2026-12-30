export type MemoryRecallMode = "strict";

export interface MemoryIngestInput {
  readonly user_id: string;
  readonly text: string;
}

export interface MemoryRecallInput {
  readonly text: string;
  readonly mode?: MemoryRecallMode;
}

export interface MemoryProvider {
  ingest(input: MemoryIngestInput): Promise<void>;
  recall(input: MemoryRecallInput): Promise<unknown>;
  close(): Promise<void>;
}
