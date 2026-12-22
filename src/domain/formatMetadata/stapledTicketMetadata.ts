import { z } from "zod";
import { digestSchema } from "../digests.js";
import { offset } from "./primitives.js";

const stapled = z.literal("stapled");
const ticketBytes = { length: offset, sha256: digestSchema };
const notStapledSchema = z.strictObject({ status: z.literal("not-stapled") });
const unknownTicketSchema = z.strictObject({
  status: z.literal("unknown"),
  reason: z.string().min(1),
});

export const macosAppMetadataSchema = z.strictObject({
  kind: z.literal("macos-app"),
  stapled_ticket: z.discriminatedUnion("status", [
    z.strictObject({
      status: stapled,
      path: z.string().min(1),
      ...ticketBytes,
    }),
    notStapledSchema,
    unknownTicketSchema,
  ]),
});
export type MacosAppMetadata = z.infer<typeof macosAppMetadataSchema>;

export const macosDmgMetadataSchema = z.strictObject({
  kind: z.literal("macos-dmg"),
  stapled_ticket: z.discriminatedUnion("status", [
    z.strictObject({ status: stapled, offset, ...ticketBytes }),
    notStapledSchema,
    unknownTicketSchema,
  ]),
});
export type MacosDmgMetadata = z.infer<typeof macosDmgMetadataSchema>;
