import type { Result } from "../domain/result.js";
import {
  Utf8NdjsonLineBuffer,
  Utf8NdjsonOversizeError,
} from "./Utf8NdjsonLineBuffer.js";

export const BRIDGE_CONNECTION_FAILURE_ID = 0;

export type JsonLineBridgeFailure =
  | {
      readonly kind: "reply_oversize";
      readonly maximumBytes: number;
      readonly observedBytes: number;
    }
  | { readonly kind: "utf8"; readonly cause: Error }
  | { readonly kind: "envelope"; readonly cause: Error }
  | { readonly kind: "unknown_id"; readonly id: number }
  | { readonly kind: "connection_rejected"; readonly cause: Error };

export interface JsonLineBridgeEnvelope<Message, Failure extends Error> {
  readonly parse: (line: string) => Result<Message, Error>;
  readonly id: (message: Message) => number;
  readonly remoteFailure: (message: Message) => Failure | undefined;
}

export interface JsonLineBridgeReaderOptions<Message, Failure extends Error> {
  readonly envelope: JsonLineBridgeEnvelope<Message, Failure>;
  readonly maxReplyBytes: () => number;
  readonly deliver: (message: Message) => boolean;
  readonly wasSent: (id: number) => boolean;
  readonly rejectInFlight: (cause: Failure) => boolean;
  readonly fail: (failure: JsonLineBridgeFailure) => void;
}

export class JsonLineBridgeReader<Message, Failure extends Error> {
  readonly #options: JsonLineBridgeReaderOptions<Message, Failure>;
  readonly #lines: Utf8NdjsonLineBuffer;
  #failed = false;

  constructor(options: JsonLineBridgeReaderOptions<Message, Failure>) {
    this.#options = options;
    this.#lines = new Utf8NdjsonLineBuffer(options.maxReplyBytes);
  }

  push(chunk: Buffer): void {
    if (this.#failed) return;
    for (const line of this.#lines.push(chunk)) {
      if (!line.ok) {
        this.#fail(
          line.error instanceof Utf8NdjsonOversizeError
            ? {
                kind: "reply_oversize",
                maximumBytes: line.error.maximumBytes,
                observedBytes: line.error.observedBytes,
              }
            : { kind: "utf8", cause: line.error },
        );
        return;
      }
      if (!this.#route(line.value)) return;
    }
  }

  finish(): void {
    if (this.#failed) return;
    const tail = this.#lines.finish();
    if (!tail.ok) this.#fail({ kind: "utf8", cause: tail.error });
  }

  reset(): void {
    this.#lines.reset();
    this.#failed = false;
  }

  #route(line: string): boolean {
    const { envelope } = this.#options;
    const parsed = envelope.parse(line);
    if (!parsed.ok)
      return this.#fail({ kind: "envelope", cause: parsed.error });
    const message = parsed.value;
    const id = envelope.id(message);
    if (id === BRIDGE_CONNECTION_FAILURE_ID) {
      const cause = envelope.remoteFailure(message);
      if (cause === undefined) return this.#fail({ kind: "unknown_id", id });
      if (!this.#options.rejectInFlight(cause))
        return this.#fail({ kind: "connection_rejected", cause });
      return true;
    }
    if (this.#options.deliver(message)) return true;
    if (this.#options.wasSent(id)) return true;
    return this.#fail({ kind: "unknown_id", id });
  }

  #fail(failure: JsonLineBridgeFailure): false {
    this.#failed = true;
    this.#lines.reset();
    this.#options.fail(failure);
    return false;
  }
}
