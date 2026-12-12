import { ParseFailureError } from "../domain/parseFailure.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactParseFailure } from "../resources/index.js";
import { createBoundedArtifactRead } from "./ArtifactFileRange.js";
import type { AssetRead } from "./AssetLayout.js";

/** Read the common asset header before the format's layout parser requests more. */
export const readAssetLayout = async <Layout>(
  { handle, initial }: StableRegularFileDescriptor,
  format: string,
  parse: (
    header: Buffer,
    fileSize: number,
    read: AssetRead,
  ) => Layout | Promise<Layout>,
  signal?: AbortSignal,
): Promise<Layout> => {
  const read = createBoundedArtifactRead(format, handle, initial.size, signal);
  const header = await read(0, 4096);
  try {
    return await parse(header, initial.size, read);
  } catch (cause: unknown) {
    if (cause instanceof ParseFailureError)
      throw artifactParseFailure(cause, signal);
    throw cause;
  }
};
