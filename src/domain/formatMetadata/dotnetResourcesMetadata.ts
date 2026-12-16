import { z } from "zod";
import {
  DOTNET_DATE_TIME_KINDS,
  DOTNET_RESOURCE_TYPE_CODE_NAMES,
  DOTNET_RESOURCE_VALUE_KINDS,
} from "../managed/dotnetResources.js";

export const dotnetResourcesMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-resources"),
  manager_header_version: z.int().min(1),
  reader_type: z.string().nullable(),
  resource_set_type: z.string().nullable(),
  set_version: z.int().min(1).max(2),
  resource_count: z.int().nonnegative(),
  type_names: z.array(z.string()),
  /** Names whose stored hash differs from ResourceReader's hash of the name. */
  name_hash_mismatches: z.int().nonnegative(),
  /** ResourceReader binary-searches the hash table; unsorted tables miss lookups. */
  name_hashes_sorted: z.boolean(),
});

export const dotnetResourcesEntryMetadataSchema = z.strictObject({
  kind: z.literal("dotnet-resources-entry"),
  resource_name: z.string(),
  /** Absolute offset of the entry's data. */
  data_offset: z.int().nonnegative(),
  value_kind: z.enum(DOTNET_RESOURCE_VALUE_KINDS),
  type_code: z.int().nonnegative().nullable(),
  type_code_name: z.enum(DOTNET_RESOURCE_TYPE_CODE_NAMES).nullable(),
  user_type_name: z.string().nullable(),
  value: z.union([z.string(), z.number(), z.boolean()]).nullable(),
  date_time_kind: z.enum(DOTNET_DATE_TIME_KINDS).exactOptional(),
  name_hash_matches: z.boolean(),
});

export type DotnetResourcesMetadata = z.infer<
  typeof dotnetResourcesMetadataSchema
>;
export type DotnetResourcesEntryMetadata = z.infer<
  typeof dotnetResourcesEntryMetadataSchema
>;
