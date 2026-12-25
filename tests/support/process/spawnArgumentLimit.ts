import { Buffer } from "node:buffer";

export const LINUX_4K_SINGLE_ARGUMENT_BYTES = 32 * 4096 - 1;

export const acceptedSpawnPayloadBytes = (input: {
  readonly pageSize: number;
  readonly argMax: number;
  readonly pointerBytes: number;
  readonly pointerCount: number;
  readonly fixedStringBytes: number;
}): number | undefined => {
  for (const [name, value] of [
    ["pageSize", input.pageSize],
    ["argMax", input.argMax],
    ["pointerBytes", input.pointerBytes],
    ["pointerCount", input.pointerCount],
    ["fixedStringBytes", input.fixedStringBytes],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error(`${name} must be a non-negative safe integer`);
  }
  if (input.pageSize < 1 || input.pointerBytes < 1 || input.pointerCount < 1)
    throw new Error(
      "page size, pointer size, and pointer count must be positive",
    );
  const singleStringBytes = 32 * input.pageSize - 1;
  const aggregatePayload =
    input.argMax -
    input.pointerCount * input.pointerBytes -
    input.fixedStringBytes -
    1;
  if (aggregatePayload < 1) return undefined;
  return Math.min(singleStringBytes, aggregatePayload);
};

export const assertSpawnArgumentsWithinLimit = (
  arguments_: readonly string[],
): void => {
  for (const argument of arguments_) {
    const bytes = Buffer.byteLength(argument);
    if (bytes > LINUX_4K_SINGLE_ARGUMENT_BYTES) {
      throw new Error(
        `spawn argument is ${bytes} bytes; one Linux argument above ${LINUX_4K_SINGLE_ARGUMENT_BYTES} bytes fails with E2BIG before the process starts. Pass the payload through a file.`,
      );
    }
  }
};
