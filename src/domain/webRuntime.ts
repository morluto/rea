import { z } from "zod";
import {
  browserAllowedOriginsSchema,
  browserObservationEndpointSchema,
  browserTargetIdSchema,
} from "./browserObservation.js";
import {
  CDP_CLEANUP_GRACE_MS,
  DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  webRuntimeCommandTimeoutSchema,
} from "./browserDeadline.js";
import { SHA256_PATTERN } from "./digests.js";
import { jsonObjectSchema } from "./jsonValue.js";
import { cdpResourceColumnSchema } from "./cdpObservationSchemas.js";
import { webTextFacts } from "./webContentArtifact.js";

const SCRIPT_ID =
  "CDP session script ID; empty for a position a request initiator reported, which has no session-script association for joining captured source or resource_start.";
const RESOURCE_LINE =
  "Zero-based line in the resource named by url, as reported by CDP: the script file for an external script (including a module-import initiator), or the HTML document for an inline script or parser markup.";
const RESOURCE_COLUMN =
  "Zero-based UTF-16 column on that line of the resource named by url, as reported by CDP. Chrome can report a negative column, for example on the first line of a script whose resource_start column is negative; it then does not locate a column in url.";
const START_LINE =
  "Zero-based line where the script text starts in its enclosing resource (the HTML document for an inline script).";
const START_COLUMN =
  "Zero-based UTF-16 column where the script text starts on that line of its enclosing resource. Chrome reports a negative column for some inline scripts; it is kept as reported and does not locate a column in that resource.";

export const webRuntimeScopeSchema = z.strictObject({
  cdp_endpoint: browserObservationEndpointSchema,
  allowed_origins: browserAllowedOriginsSchema,
  target_id: browserTargetIdSchema,
  command_timeout_ms: webRuntimeCommandTimeoutSchema,
});

const capturedSource = z.object({
  state: z.literal("captured"),
  text: z.string(),
  sha256: z.string().regex(SHA256_PATTERN),
  utf8_bytes: z.int().min(0),
  utf16_units: z.int().min(0),
});
const absentSource = z.object({
  state: z.enum(["unavailable", "excluded"]),
  reason: z.string().min(1),
});

export const webRuntimeSourceMetadataSchema = z.discriminatedUnion("state", [
  z.strictObject(capturedSource.omit({ text: true }).shape),
  z.strictObject(absentSource.shape),
]);

export const webRuntimeSourceSchema = z.object({
  script_id: z.string().min(1),
  url: z.string(),
  execution_context_id: z.int().nullable(),
  reported_execution_context: jsonObjectSchema.nullable(),
  reported_script_context_aux_data: jsonObjectSchema.nullable(),
  frame_id: z.string().nullable(),
  producer_hash: z.string().nullable(),
  source_map_url: z.string().nullable(),
  has_source_url: z.boolean().nullable(),
  language: z.string().nullable(),
  resource_start: z
    .object({
      line_number: z.int().min(0).describe(START_LINE),
      column_number: cdpResourceColumnSchema.describe(START_COLUMN),
    })
    .nullable(),
  source: z.discriminatedUnion("state", [
    capturedSource.superRefine((source, context) => {
      const facts = webTextFacts(source.text);
      for (const [field, expected] of [
        ["sha256", facts.sha256],
        ["utf8_bytes", facts.utf8Bytes],
        ["utf16_units", facts.utf16Units],
      ] as const)
        if (source[field] !== expected)
          context.addIssue({
            code: "custom",
            path: [field],
            message: `${field} does not match captured source text.`,
          });
    }),
    absentSource,
  ]),
});
export type WebRuntimeSource = z.infer<typeof webRuntimeSourceSchema>;

export const webRuntimeLocationSchema = z.object({
  script_id: z.string().describe(SCRIPT_ID),
  url: z.string().nullable(),
  line_number: z.int().min(0).describe(RESOURCE_LINE),
  column_number: cdpResourceColumnSchema.nullable().describe(RESOURCE_COLUMN),
  function_name: z.string().nullable(),
  source_association: z.enum(["script_id", "unknown"]),
});

export const webRuntimeTargetSchema = z.object({
  target_id: z.string().min(1),
  origin: z.string().min(1),
  initial_url: z.string(),
  frame_id: z.string().min(1),
  loader_id: z.string().nullable(),
});

export const WEB_RUNTIME_LIMITS = {
  protocolBytes: 64 * 1024 * 1024,
  retainedEventBytes: 8 * 1024 * 1024,
  cacheStorageEntryBytes: 8 * 1024 * 1024,
  sourceBytes: 32 * 1024 * 1024,
  commandTimeoutMs: DEFAULT_CDP_COMMAND_TIMEOUT_MS,
  cleanupTimeoutMs: CDP_CLEANUP_GRACE_MS,
} as const;
