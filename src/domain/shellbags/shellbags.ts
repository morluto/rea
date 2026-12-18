import { z } from "zod";
import { absoluteLocalPathStringSchema } from "../localPath.js";

export const SHELLBAGS_PROVIDER_IDENTITY = {
  id: "shellbags",
  name: "REA ShellBag inspector",
  version: null,
} as const;

export const SHELLBAGS_LIMITS = {
  maxHiveBytes: 512 * 1024 * 1024,
  maxBagMRUDepth: 32,
  maxRecords: 100_000,
  maxDecodedStringChars: 4096,
  maxRawValueBytes: 64 * 1024,
  maxItemsPerValue: 64,
} as const;

export const interpretShellbagsLimits = (): typeof SHELLBAGS_LIMITS =>
  ({ ...SHELLBAGS_LIMITS });

export const SHELLBAGS_INTERPRETATION_LIMITS = [
  "Embedded FAT timestamps reflect what the Shell stored when the folder view was created/updated; MRU ordering reflects recency of shell view usage.",
  "Neither is a filesystem access log, and chronology between different folders cannot be established from ShellBags alone.",
] as const;

export const inspectShellbagsInputSchema = z
  .strictObject({
    path: absoluteLocalPathStringSchema.describe(
      "Absolute path to an offline NTUSER.DAT or UsrClass.dat hive",
    ),
    hiveKind: z
      .enum(["ntuser", "usrclass"])
      .optional()
      .describe("Caller-known hive label; omit to infer only from the supplied path"),
    user: z
      .string()
      .min(1)
      .optional()
      .describe("Explicit caller-supplied user mapping; never inferred from the filename"),
  })
  .describe("Inspect an explicit offline registry hive without live-registry access");

export type InspectShellbagsInput = z.infer<typeof inspectShellbagsInputSchema>;

const userAttributionSchema = z.strictObject({
  user: z.string(),
  attributedBy: z.enum(["caller-supplied", "profile-path-context"]),
  note: z.string(),
});

const timestampSchema = z.strictObject({
  kind: z.literal("fat-datetime"),
  field: z.enum(["modified", "created", "accessed"]),
  value: z.string(),
  sourceOffset: z.number().int().nonnegative(),
  confidence: z.enum(["high", "format-dependent"]),
  note: z.string(),
});

export const shellbagRecordSchema = z.strictObject({
  hivePath: z.string(),
  rootKey: z.string(),
  keyPath: z.string(),
  valueName: z.string(),
  valueOffset: z.number().int().nonnegative().optional(),
  userAttribution: userAttributionSchema.optional(),
  itemType: z.enum([
    "bagmru-node",
    "shell-item",
    "mru-order",
    "node-slot",
    "bags-view-settings",
  ]),
  shellItemKind: z
    .enum([
      "root-folder",
      "volume",
      "filesystem-ansi",
      "filesystem-unicode",
      "network",
      "control-panel",
      "history",
      "property-view",
      "other",
      "unknown",
    ])
    .optional(),
  shellItemTypeByte: z.number().int().min(0).max(255).optional(),
  decodedName: z.string().optional(),
  pathComponents: z.array(z.string()).optional(),
  mruOrder: z.array(z.number().int().nonnegative()).optional(),
  mruPosition: z.number().int().nonnegative().optional(),
  nodeSlot: z.number().int().nonnegative().optional(),
  bagsNodeSlotKey: z.string().optional(),
  embeddedTimestamps: z.array(timestampSchema).optional(),
  rawBytes: z.string().optional(),
  warnings: z.array(z.string()),
});

export type ShellbagRecord = z.infer<typeof shellbagRecordSchema>;

export const shellbagsParseDiagnosticsSchema = z.strictObject({
  warningCounts: z.record(z.string(), z.number().int().nonnegative()),
  limitsHit: z.array(z.string()),
  unknownItems: z.number().int().nonnegative(),
  truncatedItems: z.number().int().nonnegative(),
  missingShellbagRoots: z.array(z.string()),
});

export const shellbagsResultSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().nonnegative(),
  }),
  hiveKind: z.enum(["ntuser", "usrclass", "unknown"]),
  interpretationLimits: z.array(z.string()),
  limits: z.strictObject({
    maxHiveBytes: z.number().int().positive(),
    maxBagMRUDepth: z.number().int().positive(),
    maxRecords: z.number().int().positive(),
    maxDecodedStringChars: z.number().int().positive(),
    maxRawValueBytes: z.number().int().positive(),
    maxItemsPerValue: z.number().int().positive(),
  }),
  records: z.array(shellbagRecordSchema),
  parseDiagnostics: shellbagsParseDiagnosticsSchema,
});

export type ShellbagsResult = z.infer<typeof shellbagsResultSchema>;
