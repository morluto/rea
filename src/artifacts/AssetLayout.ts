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
  /** A consistent extent can still contain regions that were not examined. */
  readonly regionsExamined: "complete" | "unknown";
}

export type AssetExtent = "consistent" | "truncated" | "trailing-bytes";

/** Positional reads return at most the bytes remaining in the admitted file. */
export type AssetRead = (offset: number, length: number) => Promise<Buffer>;

/**
 * Keep regions that fit the file and name each one that does not. A region
 * past the end is dropped, never clipped, so a listed region always holds
 * exactly its declared bytes.
 */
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
