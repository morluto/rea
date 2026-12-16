import { constants } from "node:buffer";
import type { Writable } from "node:stream";

import { bufferedJsonParts, jsonParts } from "../domain/jsonSerialization.js";
import { err, ok, type Result } from "../domain/result.js";

type JsonOutputFormat = "json" | "jsonl";

/**
 * Write ordinary JSON without constructing a document-sized string.
 *
 * `json` is indented for a terminal reader. Piped or redirected output, which
 * agents and scripts consume, is compact: indentation adds no information and
 * measured 16-45% more model tokens on real results. The value is identical.
 */
export const writeJsonOutput = async (
  value: unknown,
  destination: Writable,
  format: JsonOutputFormat = "json",
): Promise<void> => {
  await writeOutputParts(
    destination,
    jsonOutputParts(value, format, isTerminalOutput(destination)),
  );
};

/** Share bounded writes and destination ownership across structured formats. */
export const writeOutputParts = async (
  destination: Writable,
  parts: Iterable<string>,
): Promise<void> => {
  for (const part of bufferedJsonParts(parts))
    await writeOutputText(destination, part);
};

export const isTerminalOutput = (destination: Writable): boolean =>
  "isTTY" in destination && destination.isTTY === true;

/** Retain at most one writer buffer until the whole value fits in a string. */
export const jsonTextForTokenCount = (
  parts: () => Iterable<string>,
): Result<string, number> => {
  let characters = 0;
  let first = "";
  for (const part of bufferedJsonParts(parts())) {
    if (characters === 0) first = part;
    characters += part.length;
  }
  if (characters > constants.MAX_STRING_LENGTH) return err(characters);
  if (first.length === characters) return ok(first);
  let text = "";
  for (const part of parts()) text += part;
  return ok(text);
};

export const writeOutputText = (
  destination: Writable,
  part: string,
): Promise<void> =>
  new Promise((resolve, reject) => {
    const onClose = (): void => {
      destination.off("error", onError);
      reject(new Error("Output closed before the write was acknowledged"));
    };
    const onError = (cause: unknown): void => {
      destination.off("close", onClose);
      reject(cause);
    };
    destination.once("close", onClose);
    destination.once("error", onError);
    try {
      destination.write(part, (cause) => {
        destination.off("close", onClose);
        if (cause) {
          // A Writable can emit its error after invoking the write callback.
          setImmediate(() => destination.off("error", onError));
          reject(cause);
        } else {
          destination.off("error", onError);
          resolve();
        }
      });
    } catch (cause: unknown) {
      destination.off("close", onClose);
      destination.off("error", onError);
      reject(cause);
    }
  });

/** One record stays one line even when the record itself is an array. */
export function* jsonLineParts(record: unknown): Generator<string> {
  yield* jsonParts(record);
  yield "\n";
}

/** The exact formatted document, including its final newline. */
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
