import { fridaCapturePolicySchema } from "./fridaCapturePolicy.js";
import { z } from "zod";

export const fridaSessionStatusInputSchema = z.strictObject({
  session_id: z.string().uuid(),
  detail: z.enum(["complete", "summary"]).optional(),
});

export const fridaDetachmentSchema = z.strictObject({
  reason: z.string().min(1),
  crash_summary: z.string().optional(),
});

export interface FridaDetachmentOutput {
  readonly reason: string;
  readonly crash_summary?: string;
}

export const fridaDetachmentOutput = (
  detachment:
    | {
        readonly reason: string;
        readonly crashSummary?: string;
      }
    | undefined,
): { readonly detachment?: FridaDetachmentOutput } =>
  detachment === undefined
    ? {}
    : {
        detachment: {
          reason: detachment.reason,
          ...(detachment.crashSummary === undefined
            ? {}
            : { crash_summary: detachment.crashSummary }),
        },
      };

export const fridaSessionObservationSchema = z.strictObject({
  capture_limits: fridaCapturePolicySchema.optional(),
  session_id: z.string().uuid(),
  device_id: z.string(),
  state: z.enum(["paused", "running", "detached"]),
  detachment: fridaDetachmentSchema.optional(),
  target: z.string(),
  pid: z.number().int().nonnegative(),
  mode: z.enum(["attach", "spawn"]),
});

export const fridaSessionStatusSchema = fridaSessionObservationSchema.extend({
  scripts: z.array(
    z.strictObject({ script_id: z.string().uuid(), name: z.string() }),
  ),
  messages: z.array(z.unknown()),
  messages_received: z.number().int().nonnegative().optional(),
  messages_truncated: z.boolean(),
});
