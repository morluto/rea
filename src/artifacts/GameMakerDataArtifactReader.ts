import {
  DEFAULT_GAMEMAKER_READER_LIMITS,
  artifactReaderLimitMaximum,
  type GameMakerReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type { GameMakerDataMetadata } from "../domain/formatMetadata/gameMakerDataMetadata.js";
import {
  GAMEMAKER_CHUNK_HEADER_BYTES,
  GAMEMAKER_DATA_FORMAT,
  GAMEMAKER_GEN8_BYTES,
  gameMakerWord,
  parseGameMakerChunkHeader,
  parseGameMakerForm,
  parseGameMakerGeneralInfo,
  type GameMakerChunk,
} from "../domain/gameMakerData.js";
import { hexLiteral as hex } from "../domain/hexLiteral.js";
import { malformedInput, ParseFailureError } from "../domain/parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactParseFailure,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

type ExactRead = ReturnType<typeof createExactArtifactRead>;

export class GameMakerDataArtifactReader extends PositionalArtifactReader<GameMakerDataMetadata> {
  override readonly format = GAMEMAKER_DATA_FORMAT;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: GameMakerReaderLimits = DEFAULT_GAMEMAKER_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    super(path, "GameMaker data", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<GameMakerDataMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    try {
      const { formBytes, end } = parseGameMakerForm(
        await read(0, GAMEMAKER_CHUNK_HEADER_BYTES),
      );
      const limitations: string[] = [];
      if (end > fileSize)
        limitations.push(
          `The FORM chunk ends at offset ${hex(end)}; the file ends at offset ${hex(fileSize)}.`,
        );
      else if (end < fileSize)
        limitations.push(
          `The ${String(fileSize - end)} bytes after the FORM chunk ends at offset ${hex(end)} are not read.`,
        );
      const bounds = Math.min(end, fileSize);
      const chunks = await this.#chunks(read, bounds, limitations);
      const regions = [...chunks.values()].map((chunk) => ({
        path: `${chunk.name}.bin`,
        offset: chunk.offset,
        length: Math.min(chunk.declaredBytes, bounds - chunk.offset),
        metadata: {
          kind: "gamemaker-data-entry" as const,
          index: chunk.index,
          name: chunk.name,
          declared_bytes: chunk.declaredBytes,
        },
      }));
      return budgetedPositionalEntries(
        {
          regions,
          metadata: {
            kind: "gamemaker-data",
            file_bytes: fileSize,
            form_bytes: formBytes,
            chunk_count: chunks.size,
            ...(await this.#facts(read, chunks, bounds, limitations)),
          },
          complete: limitations.length === 0,
          limitations,
        },
        this.format,
        fileSize,
        this.expandedBytes,
      );
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError)
        throw artifactParseFailure(cause, signal);
      throw cause;
    }
  }

  async #chunks(
    read: ExactRead,
    bounds: number,
    limitations: string[],
  ): Promise<ReadonlyMap<string, GameMakerChunk>> {
    const chunks = new Map<string, GameMakerChunk>();
    let at = GAMEMAKER_CHUNK_HEADER_BYTES;
    while (at < bounds) {
      if (bounds - at < GAMEMAKER_CHUNK_HEADER_BYTES) {
        limitations.push(
          `The ${String(bounds - at)} bytes at offset ${hex(at)} are too few for a chunk header.`,
        );
        break;
      }
      if (chunks.size >= this.limits.chunk_count)
        throw artifactReaderLimitFailure(
          "artifact_limits.gamemaker.chunk_count",
          this.limits.chunk_count,
          "count",
          { lowerBound: chunks.size + 1 },
          "memory",
        );
      const chunk = parseGameMakerChunkHeader(
        await read(at, GAMEMAKER_CHUNK_HEADER_BYTES),
        at,
        chunks.size,
      );
      if (chunks.has(chunk.name))
        throw malformedInput(
          this.format,
          `The chunk ${chunk.name} at offset ${hex(at)} repeats an earlier chunk.`,
          { offset: at, field: "chunk-name" },
        );
      chunks.set(chunk.name, chunk);
      at = chunk.offset + chunk.declaredBytes;
      if (at > bounds)
        limitations.push(
          `The chunk ${chunk.name} declares ${String(chunk.declaredBytes)} bytes from offset ${hex(chunk.offset)}; only ${String(bounds - chunk.offset)} are present.`,
        );
    }
    return chunks;
  }

  async #facts(
    read: ExactRead,
    chunks: ReadonlyMap<string, GameMakerChunk>,
    bounds: number,
    limitations: string[],
  ): Promise<
    Omit<
      GameMakerDataMetadata,
      "kind" | "file_bytes" | "form_bytes" | "chunk_count"
    >
  > {
    const general = chunks.get("GEN8");
    if (general === undefined)
      throw malformedInput(this.format, "The FORM chunk has no GEN8 chunk.", {
        offset: GAMEMAKER_CHUNK_HEADER_BYTES,
        field: "GEN8",
      });
    const present = (chunk: GameMakerChunk): number =>
      Math.min(chunk.declaredBytes, bounds - chunk.offset);
    const { facts, strings } = parseGameMakerGeneralInfo(
      await read(
        general.offset,
        Math.min(present(general), GAMEMAKER_GEN8_BYTES),
      ),
      general.offset,
    );
    const table = chunks.get("STRG");
    const tableEnd = table === undefined ? 0 : table.offset + present(table);
    const stringCount =
      table === undefined || present(table) < 4
        ? null
        : gameMakerWord(await read(table.offset, 4));
    const recordsAt =
      table === undefined || stringCount === null
        ? tableEnd
        : table.offset + 4 + stringCount * 4;
    const text = async (
      field: string,
      pointer: number,
    ): Promise<string | null> => {
      if (pointer === 0) return null;
      const at = pointer - 4;
      if (at < recordsAt || pointer > tableEnd) {
        limitations.push(
          `The ${field} string pointer ${hex(pointer)} is outside the STRG chunk or inside its pointer table.`,
        );
        return null;
      }
      const length = gameMakerWord(await read(at, 4));
      if (length > tableEnd - pointer) {
        limitations.push(
          `The ${field} string at offset ${hex(pointer)} declares ${String(length)} bytes; the STRG chunk has ${String(tableEnd - pointer)} left.`,
        );
        return null;
      }
      if (length > this.limits.string_bytes) {
        const parameter = "artifact_limits.gamemaker.string_bytes";
        const maximum = artifactReaderLimitMaximum(parameter);
        const recovery =
          length <= maximum
            ? `Set ${parameter} to at least ${String(length)} to read it.`
            : `The maximum of ${parameter} is ${String(maximum)} bytes.`;
        limitations.push(
          `The ${field} string at offset ${hex(pointer)} was not read. It declares ${String(length)} bytes, more than the ${String(this.limits.string_bytes)}-byte limit. ${recovery}`,
        );
        return null;
      }
      const value = decodeUtf8PreservingBomOrNull(await read(pointer, length));
      if (value === null) limitations.push(`The ${field} string is not UTF-8.`);
      return value;
    };
    return {
      ...facts,
      file_name: await text("file name", strings.file_name),
      configuration: await text("configuration", strings.configuration),
      name: await text("name", strings.name),
      display_name: await text("display name", strings.display_name),
      string_count: stringCount,
    };
  }
}
