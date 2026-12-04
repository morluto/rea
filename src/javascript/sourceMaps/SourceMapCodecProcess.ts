import { createInterface } from "node:readline";
import { readStableArtifact } from "../../resources/index.js";
import {
  selectedSourceMapLimits,
  sourceMapLimitsSchema,
} from "../../domain/sourceMapLimits.js";
import { traceSourceMap } from "./TraceSourceMap.js";
import {
  isSourceMapFailure,
  isSourceMapLimit,
  SOURCE_MAP_FORMAT,
  sourceMapLimitFailure,
} from "../../domain/sourceMapFormat.js";
import { malformedInput } from "../../domain/parseFailure.js";
import {
  codecSourceMapLimitFieldSchema,
  sourceMapCodecInputSchema,
  sourceMapCodecReplySchema,
} from "./SourceMapCodecProtocol.js";
import { z } from "zod";
import { decodeStrictUtf8 } from "../../domain/strictUtf8.js";

/** Dedicated process entrypoint invoked only for an explicitly selected map. */
const execute = async (
  path: string | undefined,
  selection: unknown,
): Promise<string> => {
  try {
    if (path === undefined)
      throw malformedInput(SOURCE_MAP_FORMAT, "Codec request path is missing.");
    const selected = sourceMapLimitsSchema.parse(selection);
    const limits = selectedSourceMapLimits(selected);
    const data = await readStableArtifact(path, limits.outputBytes);
    // Source maps on disk may carry a BOM signature (RFC 8259 8.1).
    const text = decodeStrictUtf8(data.bytes, "strip-signature");
    const value: unknown = JSON.parse(text);
    const input = sourceMapCodecInputSchema.parse(value);
    if (Buffer.byteLength(input.text) > limits.mapBytes)
      throw sourceMapLimitFailure(
        `Source map exceeds codec input admission.`,
        "map_bytes",
        limits.mapBytes,
      );
    const report = traceSourceMap(
      input.text,
      input.url,
      input.position,
      limits,
    );
    const reply = JSON.stringify(
      sourceMapCodecReplySchema.parse({ state: "success", report }),
    );
    if (Buffer.byteLength(reply) > limits.outputBytes)
      throw sourceMapLimitFailure(
        `Complete source-map point evidence exceeds output admission; no partial evidence was returned.`,
        "output_bytes",
        limits.outputBytes,
      );
    return reply;
  } catch (cause: unknown) {
    if (
      !(
        isSourceMapFailure(cause) ||
        cause instanceof z.ZodError ||
        cause instanceof SyntaxError
      )
    )
      throw cause;
    const parsedLimit = isSourceMapLimit(cause)
      ? codecSourceMapLimitFieldSchema.safeParse(cause.failure.limit.name)
      : undefined;
    return JSON.stringify({
      state: "failure",
      reason:
        !isSourceMapFailure(cause) ||
        cause.kind === "malformed" ||
        cause.kind === "truncated"
          ? "malformed"
          : cause.kind,
      message: cause.message,
      ...(parsedLimit?.success && isSourceMapLimit(cause)
        ? {
            limit: {
              field: parsedLimit.data,
              maximum: cause.failure.limit.maximum,
            },
          }
        : {}),
    });
  }
};

if (process.argv[2] === "--session") {
  const requests = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  for await (const line of requests) {
    const request = JSON.parse(line);
    const reply = await execute(request.path, request.limits);
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(reply + "\n", (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }
} else {
  process.stdout.write(
    await execute(process.argv[2], JSON.parse(process.argv[3] ?? "{}")),
  );
}
