import { z } from "zod";

export const appleBundleLayoutSchema = z.enum([
  "contents",
  "root",
  "versioned-framework",
  "flattened-framework",
]);

export const bundleResourceRootSchema = z.strictObject({
  caller_path: z.string().min(1),
  canonical_path: z.string().min(1),
  info_plist_path: z.string().min(1),
  layout: appleBundleLayoutSchema,
  executable_sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .nullable(),
});

export type BundleResourceRoot = z.infer<typeof bundleResourceRootSchema>;

export interface ResolvedAppBundleResourceRoot {
  readonly callerPath: string;
  readonly canonicalPath: string;
  readonly infoPlistPath: string;
  readonly layout: BundleResourceRoot["layout"];
  readonly executableSha256: string | null;
}

export const bundleResourceBoundResultSchema = <Fields extends z.ZodRawShape>(
  executableSha256: z.ZodType<string>,
  fields: Fields,
) =>
  z.union([
    z.strictObject({
      target_sha256: executableSha256,
      resource_root: bundleResourceRootSchema.optional(),
      ...fields,
    }),
    z.strictObject({
      target_sha256: z.null(),
      resource_root: bundleResourceRootSchema,
      ...fields,
    }),
  ]);
