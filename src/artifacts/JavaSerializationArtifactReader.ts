import { setImmediate } from "node:timers/promises";

import { parseJavaSerialization } from "../domain/java/javaSerialization.js";
import {
  JAVA_SERIALIZATION_CLASS_DATA_LIMIT,
  JAVA_SERIALIZATION_HANDLE_LIMIT,
  JAVA_SERIALIZATION_MEMBER_LIMIT,
} from "../domain/java/javaSerializationLimits.js";
import { JAVA_SERIALIZATION_FORMAT } from "../domain/java/javaSerializationProtocol.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  yieldArtifactRead,
  type ArtifactEntry,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  positionalParseFailure,
  type PositionalParserAllowance,
} from "./PositionalArtifactReader.js";
import { RootObservationArtifactReader } from "./RootObservationArtifactReader.js";

const MAX_STREAM_BYTES = 64 * 1024 * 1024;

export class JavaSerializationArtifactReader extends RootObservationArtifactReader {
  readonly format = JAVA_SERIALIZATION_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly maxStreamBytes = MAX_STREAM_BYTES,
  ) {
    super(path, "Java serialization stream", admitted);
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.prepareEntries(signal);
    options?.onCoverage?.({
      status: this.limitations.length === 0 ? "complete" : "unknown",
      limitations: [...this.limitations],
    });
    await yieldArtifactRead(signal);
  }

  protected async prepareObservation(signal?: AbortSignal): Promise<void> {
    const { handle, initial } = await this.source.read(signal);
    if (initial.size > this.maxStreamBytes)
      throw artifactFixedLimitFailure(
        {
          name: "The Java serialization stream byte ceiling",
          kind: "input",
          limit: this.maxStreamBytes,
          unit: "bytes",
        },
        `the stream is ${String(initial.size)} bytes, exceeding the fixed ${String(this.maxStreamBytes)}-byte ceiling`,
        "file-size",
      );
    const read = createExactArtifactRead(
      this.format,
      handle,
      initial.size,
      signal,
    );
    try {
      const { metadata, limitations } = await parseJavaSerialization(
        await read(0, initial.size),
        async () => {
          await setImmediate();
          this.assertOpen(signal);
        },
      );
      await this.source.read(signal);
      this.publishObservation(metadata, limitations);
    } catch (cause: unknown) {
      throw positionalParseFailure(cause, ALLOWANCES, signal);
    }
  }
}

const ALLOWANCES: ReadonlyMap<string, PositionalParserAllowance> = new Map([
  [
    JAVA_SERIALIZATION_HANDLE_LIMIT,
    {
      fixedAllowance: {
        name: "The Java serialization handle allowance",
        unit: "count",
      },
      boundary: "capacity",
    },
  ],
  [
    JAVA_SERIALIZATION_MEMBER_LIMIT,
    {
      fixedAllowance: {
        name: "The Java serialization member allowance",
        unit: "count",
      },
      boundary: "capacity",
    },
  ],
  [
    JAVA_SERIALIZATION_CLASS_DATA_LIMIT,
    {
      fixedAllowance: {
        name: "The Java serialization class data allowance",
        unit: "count",
      },
      boundary: "capacity",
    },
  ],
]);
