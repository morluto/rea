interface ArtifactRange {
  readonly offset: number;
  readonly bytes: number;
}

export const fileOffsetRangeLocation = (start: number, end: number) => ({
  kind: "file-offset-range" as const,
  start,
  end,
});

export const artifactRangeLocation = ({ offset, bytes }: ArtifactRange) =>
  fileOffsetRangeLocation(offset, offset + bytes);

/** Check a schema-validated nonnegative byte range against its carrier size. */
export const insideArtifact =
  (fileBytes: number) =>
  ({ offset, bytes }: ArtifactRange): boolean =>
    offset <= fileBytes - bytes;
