import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import {
  LUA_BYTECODE_DEPTH_LIMIT,
  LUA_BYTECODE_FILE_BYTES_LIMIT,
  LUA_BYTECODE_MAX_BYTES,
  LUA_BYTECODE_MAX_DEPTH,
  LUA_BYTECODE_MAX_PATH_BYTES,
  LUA_BYTECODE_MAX_PROTOTYPES,
  LUA_BYTECODE_PATH_BYTES_LIMIT,
  LUA_BYTECODE_PROTOTYPE_LIMIT,
  parseLuaBytecode,
  type LuaBytecodeMetadata,
} from "../domain/luaBytecode.js";
import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  positionalRegionEntry,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

/**
 * Lua precompiled chunk (`.luac`): the header facts each Lua version writes
 * and every function prototype's instruction array as a stored byte range.
 * Nothing is decompiled or executed.
 */
export class LuaBytecodeArtifactReader extends PositionalArtifactReader<LuaBytecodeMetadata> {
  override readonly format = "lua-bytecode" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
  ) {
    super(path, "Lua bytecode chunk", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<LuaBytecodeMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    if (fileSize > LUA_BYTECODE_MAX_BYTES)
      throw artifactFixedLimitFailure(
        {
          name: "The Lua bytecode chunk byte ceiling",
          kind: "input",
          limit: LUA_BYTECODE_MAX_BYTES,
          unit: "bytes",
        },
        `the chunk is ${String(fileSize)} bytes, exceeding the fixed ${String(LUA_BYTECODE_MAX_BYTES)}-byte ceiling`,
        "file-size",
      );
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    let layout: ReturnType<typeof parseLuaBytecode>;
    try {
      layout = parseLuaBytecode(await read(0, fileSize));
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError) {
        if (cause.failure.kind === "limit") {
          const { name, maximum } = cause.failure.limit;
          if (name === LUA_BYTECODE_FILE_BYTES_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The Lua bytecode chunk byte ceiling",
                kind: "input",
                limit: maximum,
                unit: "bytes",
              },
              cause.message,
              "file-size",
              { cause },
            );
          if (name === LUA_BYTECODE_PROTOTYPE_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The Lua chunk prototype allowance",
                kind: "parser",
                limit: maximum,
                unit: "count",
              },
              cause.message,
              "capacity",
              { cause },
            );
          if (name === LUA_BYTECODE_DEPTH_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The Lua chunk prototype nesting allowance",
                kind: "parser",
                limit: maximum,
                unit: "levels",
              },
              cause.message,
              "capacity",
              { cause },
            );
          if (name === LUA_BYTECODE_PATH_BYTES_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The Lua chunk prototype path allowance",
                kind: "parser",
                limit: LUA_BYTECODE_MAX_PATH_BYTES,
                unit: "bytes",
              },
              cause.message,
              "memory",
              { cause },
            );
        }
        throw artifactParseFailure(cause, signal);
      }
      throw cause;
    }
    this.assertOpen(signal);
    // Every prototype's code is a distinct extractable range; admit the
    // aggregate readable bytes before building entries.
    const expansionBudget =
      this.expandedBytes ?? artifactExpansionBudgetBytes(fileSize);
    let declaredBytes = 0n;
    for (const region of layout.regions) declaredBytes += BigInt(region.length);
    if (declaredBytes > BigInt(expansionBudget))
      throw artifactReaderLimitFailure(
        "artifact_limits.expanded_bytes",
        expansionBudget,
        "bytes",
        declaredBytes,
        "memory",
      );
    const entries = layout.regions.map((region) =>
      positionalRegionEntry(region, "lua-bytecode", region.metadata),
    );
    return {
      entries,
      coverage: {
        status: layout.complete ? "complete" : "unknown",
        limitations: [...layout.limitations],
      },
      formatMetadata: layout.metadata,
    };
  }
}
