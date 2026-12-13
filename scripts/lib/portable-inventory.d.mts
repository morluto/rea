export interface PortableManifestFile {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}
export function verifyPortableInventory(
  directory: string,
  files: readonly { readonly path: string }[],
): Promise<void>;
export function verifyPortableContents(
  directory: string,
  files: readonly PortableManifestFile[],
): Promise<void>;
export function readPortableManifest(path: string): Promise<{
  readonly files: readonly PortableManifestFile[];
  readonly runtime?: unknown;
  readonly package?: unknown;
  readonly version?: unknown;
  readonly dependencies?: unknown;
}>;
export function verifyPortableDirectory(
  directory: string,
): ReturnType<typeof readPortableManifest>;
export function hashPortableFile(
  path: string,
  expectedSize?: number,
): Promise<{ size: number; sha256: string }>;
