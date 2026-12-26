import { z } from "zod";

import { offset, uint8, uint16, uint32 } from "./primitives.js";

const componentStatusSchema = z.enum([
  "read",
  "absent",
  "ambiguous",
  "incomplete-directory",
  "unreadable",
  "malformed",
  "unsupported",
]);
export type JavaCardComponentStatus = z.infer<typeof componentStatusSchema>;

const aid = z.string().regex(/^(?:[0-9a-f]{2}){5,16}$/u);

export const javaCardCapMetadataSchema = z.strictObject({
  kind: z.literal("java-card-cap"),
  header_status: componentStatusSchema,
  format_version: z.string().nullable(),
  flags: uint8.nullable(),
  package: z
    .strictObject({
      aid,
      version: z.string(),
      name: z.string().nullable(),
    })
    .nullable(),
  applet_status: componentStatusSchema,
  applets: z.array(z.strictObject({ aid, install_method_offset: uint16 })),
  component_count: uint32,
  components: z.array(
    z.strictObject({
      name: z.string(),
      path: z.string(),
      size: offset.nullable(),
    }),
  ),
});
export type JavaCardCapMetadata = z.infer<typeof javaCardCapMetadataSchema>;
