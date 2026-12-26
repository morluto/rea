export function requireCheckpointCliRefusal(
  operation: () => Promise<unknown>,
  expectedCode: string,
): Promise<{ readonly code: string; readonly [key: string]: unknown }>;

export function assertCheckpointRefusalPreservesManifest(
  operation: () => Promise<unknown>,
  manifestPath: string,
  expectedBytes: Uint8Array,
): Promise<{ readonly code: string; readonly [key: string]: unknown }>;
