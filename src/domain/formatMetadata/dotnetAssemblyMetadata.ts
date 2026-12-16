import { z } from "zod";

const manifestResourceVisibility = z.enum(["public", "private", "unknown"]);

export const dotnetAssemblyMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-assembly"),
  /** ManifestResource rows in the metadata. */
  resource_count: z.int().nonnegative(),
  /** Rows whose data is embedded in this module's Resources directory. */
  embedded_count: z.int().nonnegative(),
  /** Rows that name another file or assembly; their bytes are not here. */
  linked_resources: z.array(
    z.strictObject({
      resource_name: z.string(),
      token: z.string(),
      implementation_token: z.string().nullable(),
    }),
  ),
  /** File offset and size of the CLI Resources directory, when present. */
  resources_directory: z
    .strictObject({
      offset: z.int().nonnegative(),
      size: z.int().nonnegative(),
    })
    .nullable(),
});

export const dotnetAssemblyResourceMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-assembly-resource"),
  resource_name: z.string(),
  /** ManifestResource metadata token. */
  token: z.string(),
  flags: z.int().nonnegative(),
  visibility: manifestResourceVisibility,
  /** Offset of the resource's length prefix within the Resources directory. */
  declared_offset: z.int().nonnegative(),
});

export type DotnetAssemblyMetadata = z.infer<
  typeof dotnetAssemblyMetadataSchema
>;
export type DotnetAssemblyResourceMetadata = z.infer<
  typeof dotnetAssemblyResourceMetadataSchema
>;
