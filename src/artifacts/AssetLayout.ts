import {
  malformedInput,
  type ParseFailureError,
} from "../domain/parseFailure.js";

export interface AssetRegion<Role extends string> {
  readonly path: string;
  readonly role: Role;
  readonly index: number;
  readonly offset: number;
  readonly length: number;
}

export interface AssetLayout<Metadata, Region extends AssetRegion<string>> {
  readonly metadata: Metadata;
  readonly regions: readonly Region[];
  readonly limitations: readonly string[];
  readonly regionsExamined: "complete" | "unknown";
}

export type AssetExtent = "consistent" | "truncated" | "trailing-bytes";

export const assetLayoutEntries = <
  Metadata extends { readonly extent_check: AssetExtent },
  Region extends AssetRegion<string>,
  Entry,
>(
  layout: AssetLayout<Metadata, Region>,
  entryFor: (region: Region) => Entry,
) => ({
  entries: layout.regions.map(entryFor),
  coverage: {
    status:
      layout.metadata.extent_check === "consistent" &&
      layout.regionsExamined === "complete"
        ? ("complete" as const)
        : ("unknown" as const),
    limitations: [...layout.limitations],
  },
  formatMetadata: layout.metadata,
});

export type AssetRead = (offset: number, length: number) => Promise<Buffer>;

export const fitRegions = <Region extends AssetRegion<string>>(
  format: string,
  regions: readonly Region[],
  fileSize: number,
  declaredEnd: number,
): {
  readonly regions: Region[];
  readonly limitations: string[];
  readonly extent: AssetExtent;
} => {
  const kept: Region[] = [];
  const limitations: string[] = [];
  for (const region of regions)
    if (region.offset + region.length <= fileSize) kept.push(region);
    else
      limitations.push(
        `${format} ${region.role} ${String(region.index)} declares bytes ${String(region.offset)}..${String(region.offset + region.length)} but the file ends at ${String(fileSize)}; the file is truncated and the region was not listed.`,
      );
  if (limitations.length === 0 && declaredEnd > fileSize)
    limitations.push(
      `${format} declares ${String(declaredEnd)} bytes but the file holds ${String(fileSize)}; the file is truncated.`,
    );
  const extent: AssetExtent =
    limitations.length > 0
      ? "truncated"
      : declaredEnd < fileSize
        ? "trailing-bytes"
        : "consistent";
  if (extent === "trailing-bytes")
    limitations.push(
      `${String(fileSize - declaredEnd)} byte(s) follow the last declared ${format} region at offset ${String(declaredEnd)}; they were not interpreted.`,
    );
  return { regions: kept, limitations, extent };
};

export const malformed = (
  format: string,
  detail: string,
  offset: number,
): ParseFailureError<"malformed"> => malformedInput(format, detail, { offset });
