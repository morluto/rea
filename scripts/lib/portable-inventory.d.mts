import type {
  ManifestFailure,
  PortableManifestFile,
  readPortableManifest,
} from "./portable-manifest.mjs";
export type { PortableManifestFile } from "./portable-manifest.mjs";
export { readPortableManifest } from "./portable-manifest.mjs";
export function formatPortableManifestFailure(error: ManifestFailure): string;
export function verifyPortableInventory(
  directory: string,
  files: readonly { readonly path: string }[],
): Promise<void>;
export function verifyPortableContents(
  directory: string,
  files: readonly PortableManifestFile[],
): Promise<void>;
export function verifyPortableDirectory(
  directory: string,
): ReturnType<typeof readPortableManifest>;
export function hashPortableFile(
  path: string,
  expectedSize?: number,
): Promise<{ size: number; sha256: string }>;
