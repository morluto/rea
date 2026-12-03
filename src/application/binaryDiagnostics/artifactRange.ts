interface ArtifactRange {
  readonly offset: number;
  readonly bytes: number;
}

export const artifactRangeLocation = ({ offset, bytes }: ArtifactRange) => ({
  kind: "file-offset-range" as const,
  start: offset,
  end: offset + bytes,
});

/** Check a schema-validated nonnegative byte range against its carrier size. */
export const insideArtifact =
  (fileBytes: number) =>
  ({ offset, bytes }: ArtifactRange): boolean =>
    offset <= fileBytes - bytes;
