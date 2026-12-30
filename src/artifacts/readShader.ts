import {
  SHADER_RECORD_LIMIT,
  SHADER_TEXT_LIMIT,
} from "../domain/shaderReflection.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
} from "../resources/index.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";

const MAX_SHADER_BYTES = 16 * 1024 * 1024;

export const readShader = async <T>(
  { initial, handle }: StableRegularFileDescriptor,
  format: "dxbc" | "spirv",
  parse: (bytes: Buffer) => T,
  signal?: AbortSignal,
): Promise<T> => {
  if (initial.size > MAX_SHADER_BYTES)
    throw artifactFixedLimitFailure(
      {
        name: "The shader file allowance",
        kind: "bytes",
        limit: MAX_SHADER_BYTES,
        unit: "bytes",
      },
      `Shader file requires ${String(initial.size)} bytes, above the ${String(MAX_SHADER_BYTES)}-byte buffer allowance.`,
      "capacity",
    );
  try {
    return parse(
      await readArtifactFileBytes(
        format,
        handle,
        0,
        initial.size,
        initial.size,
        signal,
      ),
    );
  } catch (cause) {
    if (cause instanceof ParseFailureError && cause.failure.kind === "limit") {
      const { name, maximum } = cause.failure.limit;
      if (name === SHADER_RECORD_LIMIT)
        throw artifactFixedLimitFailure(
          {
            name: "The shader reflection record allowance",
            kind: "count",
            limit: maximum,
            unit: "records",
          },
          cause.message,
          "capacity",
          { cause },
        );
      if (name === SHADER_TEXT_LIMIT)
        throw artifactFixedLimitFailure(
          {
            name: "The shader reflection text allowance",
            kind: "bytes",
            limit: maximum,
            unit: "bytes",
          },
          cause.message,
          "capacity",
          { cause },
        );
    }
    throw artifactParseFailure(cause, signal);
  }
};
