import { addAbortListener } from "node:events";
import { constants } from "node:buffer";
import type { Writable } from "node:stream";

import { bufferedJsonParts, jsonParts } from "../domain/jsonSerialization.js";
import { err, ok, type Result } from "../domain/result.js";

type JsonOutputFormat = "json" | "jsonl";

export const writeJsonOutput = async (
  value: unknown,
  destination: Writable,
  format: JsonOutputFormat = "json",
  signal?: AbortSignal,
): Promise<void> => {
  await writeOutputParts(
    destination,
    jsonOutputParts(value, format, isTerminalOutput(destination)),
    signal,
  );
};

export const writeOutputParts = async (
  destination: Writable,
  parts: Iterable<string>,
  signal?: AbortSignal,
): Promise<void> => {
  for (const part of bufferedJsonParts(parts))
    await writeOutputText(destination, part, signal);
};

export const isTerminalOutput = (destination: Writable): boolean =>
  "isTTY" in destination && destination.isTTY === true;

export const jsonTextForTokenCount = (
  parts: () => Iterable<string>,
): Result<string, number> => {
  let characters = 0;
  let text = "";
  const cacheLimit = 1024 * 1024;
  for (const part of bufferedJsonParts(parts())) {
    characters += part.length;
    text = characters <= cacheLimit ? text + part : "";
  }
  if (characters > constants.MAX_STRING_LENGTH) return err(characters);
  if (text.length === characters) return ok(text);
  for (const part of parts()) text += part;
  return ok(text);
};

export const writeOutputText = (
  destination: Writable,
  part: string,
  signal?: AbortSignal,
): Promise<void> =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const cancellation =
      signal === undefined
        ? undefined
        : addAbortListener(signal, () => reject(signal.reason));
    const onClose = (): void => {
      cancellation?.[Symbol.dispose]();
      destination.off("error", onError);
      reject(new Error("Output closed before the write was acknowledged"));
    };
    const onError = (cause: unknown): void => {
      cancellation?.[Symbol.dispose]();
      destination.off("close", onClose);
      reject(cause);
    };
    destination.once("close", onClose);
    destination.once("error", onError);
    try {
      destination.write(part, (cause) => {
        cancellation?.[Symbol.dispose]();
        destination.off("close", onClose);
        if (cause) {
          setImmediate(() => destination.off("error", onError));
          reject(cause);
        } else {
          destination.off("error", onError);
          resolve();
        }
      });
    } catch (cause: unknown) {
      cancellation?.[Symbol.dispose]();
      destination.off("close", onClose);
      destination.off("error", onError);
      reject(cause);
    }
  });

export function* jsonLineParts(record: unknown): Generator<string> {
  yield* jsonParts(record);
  yield "\n";
}

export function* jsonOutputParts(
  value: unknown,
  format: JsonOutputFormat,
  pretty = true,
): Generator<string> {
  if (format === "jsonl" && Array.isArray(value)) {
    for (const item of value) yield* jsonLineParts(item);
    return;
  }
  yield* jsonParts(value, pretty && format === "json");
  yield "\n";
}
