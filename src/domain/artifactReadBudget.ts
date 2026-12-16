export interface ArtifactReadBudget {
  readonly parameter: string;
  readonly maximumBytes: number;
  readonly defaultBytes: number;
  readonly minimumBytes: number;
  readonly ceilingBytes: number;
}

export const PE_FILE_CEILING_BYTES = 0xffffffff;

export const DEFAULT_STATIC_READ_BYTES = 67108864;

export const maxFileBytesReadBudget = (
  maximumBytes: number,
  ceilingBytes: number,
  defaultBytes = DEFAULT_STATIC_READ_BYTES,
): ArtifactReadBudget => ({
  parameter: "max_file_bytes",
  maximumBytes,
  defaultBytes,
  minimumBytes: 64,
  ceilingBytes,
});
