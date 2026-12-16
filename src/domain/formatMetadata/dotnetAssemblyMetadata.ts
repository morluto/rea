import { z } from "zod";

const manifestResourceVisibility = z.enum(["public", "private", "unknown"]);

export const dotnetAssemblyMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-assembly"),
  resource_count: z.int().nonnegative(),
  embedded_count: z.int().nonnegative(),
  linked_resources: z.array(
    z.strictObject({
      resource_name: z.string(),
      token: z.string(),
      implementation_token: z.string().nullable(),
    }),
  ),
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
  token: z.string(),
  flags: z.int().nonnegative(),
  visibility: manifestResourceVisibility,
  declared_offset: z.int().nonnegative(),
});

export type DotnetAssemblyMetadata = z.infer<
  typeof dotnetAssemblyMetadataSchema
>;
export type DotnetAssemblyResourceMetadata = z.infer<
  typeof dotnetAssemblyResourceMetadataSchema
>;
