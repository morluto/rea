import { ParseFailureError } from "../domain/parseFailure.js";
import {
  NDS_BANNER_MAX_BYTES,
  NDS_DIRECTORY_DEPTH_LIMIT,
  NDS_HEADER_BYTES,
  NDS_MAX_FAT_BYTES,
  NDS_MAX_FNT_BYTES,
  NDS_MAX_OVERLAY_TABLE_BYTES,
  NDS_PATH_BYTES_LIMIT,
  NDS_UNREADABLE_AREA_BYTES,
  NDS_UNREADABLE_AREA_OFFSET,
  ndsTableReadRange,
  parseNdsHeader,
  parseNdsLayout,
  type NdsLayoutLimits,
  type NdsMetadata,
} from "../domain/ndsRom.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  artifactFixedLimitFailure,
  artifactParseFailure,
} from "../resources/index.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  budgetedPositionalEntries,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

export class NdsRomArtifactReader extends PositionalArtifactReader<NdsMetadata> {
  override readonly format = "nds" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly expandedBytes?: number,
    private readonly layoutLimits?: NdsLayoutLimits,
  ) {
    super(path, "Nintendo DS ROM", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<NdsMetadata>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    let layout: ReturnType<typeof parseNdsLayout>;
    try {
      const header = parseNdsHeader(
        await read(0, Math.min(NDS_HEADER_BYTES, fileSize)),
      );
      const tableLimitations: string[] = [];
      const table = async (
        name: string,
        declared: { readonly offset: number; readonly length: number },
        ceiling: number,
      ): Promise<Buffer | undefined> => {
        const range = ndsTableReadRange(name, declared, fileSize, ceiling);
        tableLimitations.push(...range.limitations);
        if (range.offset === undefined) return undefined;
        return read(range.offset, range.length);
      };
      const { metadata } = header;
      const tables = {
        fat: await table("FAT", metadata.fat, NDS_MAX_FAT_BYTES),
        fnt: await table("FNT", metadata.fnt, NDS_MAX_FNT_BYTES),
        arm9Overlays: await table(
          "ARM9 overlay table",
          metadata.arm9_overlay_table,
          NDS_MAX_OVERLAY_TABLE_BYTES,
        ),
        arm7Overlays: await table(
          "ARM7 overlay table",
          metadata.arm7_overlay_table,
          NDS_MAX_OVERLAY_TABLE_BYTES,
        ),
        banner:
          metadata.banner_offset > 0 && metadata.banner_offset < fileSize
            ? await read(
                metadata.banner_offset,
                Math.min(
                  NDS_BANNER_MAX_BYTES,
                  fileSize - metadata.banner_offset,
                ),
              )
            : undefined,
        unreadableArea:
          fileSize > NDS_UNREADABLE_AREA_OFFSET
            ? await read(
                NDS_UNREADABLE_AREA_OFFSET,
                Math.min(
                  NDS_UNREADABLE_AREA_BYTES,
                  fileSize - NDS_UNREADABLE_AREA_OFFSET,
                ),
              )
            : undefined,
      };
      this.assertOpen(signal);
      layout = parseNdsLayout(
        header,
        tables,
        fileSize,
        tableLimitations,
        this.layoutLimits,
      );
    } catch (cause: unknown) {
      if (cause instanceof ParseFailureError) {
        if (cause.failure.kind === "limit") {
          const { name, maximum } = cause.failure.limit;
          if (name === NDS_PATH_BYTES_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The Nintendo DS ROM expanded path allowance",
                kind: "parser",
                limit: maximum,
                unit: "bytes",
              },
              cause.message,
              "memory",
              { cause },
            );
          if (name === NDS_DIRECTORY_DEPTH_LIMIT)
            throw artifactFixedLimitFailure(
              {
                name: "The Nintendo DS ROM directory depth allowance",
                kind: "parser",
                limit: maximum,
                unit: "levels",
              },
              cause.message,
              "capacity",
              { cause },
            );
        }
        throw artifactParseFailure(cause, signal);
      }
      throw cause;
    }
    return budgetedPositionalEntries(
      layout,
      this.format,
      fileSize,
      this.expandedBytes,
    );
  }
}
