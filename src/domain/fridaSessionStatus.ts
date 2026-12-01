import { fridaCapturePolicySchema } from "./fridaCapturePolicy.js";
import { z } from "zod";

/** Delivery selection is separate from the provider's live session lookup. */
export const fridaSessionStatusInputSchema = z.strictObject({
  session_id: z.string().uuid(),
  detail: z.enum(["complete", "summary"]).optional(),
});

/**
 * Why Frida detached a session, present only once it has. `reason` is
 * Frida's value (application-requested, process-replaced, process-terminated,
 * connection-terminated, device-lost), or `unobserved` when the session was
 * detached but Frida delivered no reason. `crash_summary` is Frida's summary
 * when the target crashed, bounded to {@link FRIDA_CRASH_SUMMARY_MAX_BYTES};
 * `crash_summary_truncated` says whether the bound cut it.
 */
export const fridaDetachmentSchema = z.strictObject({
  reason: z.string().min(1),
  crash_summary: z.string().optional(),
  crash_summary_truncated: z.boolean().optional(),
});

/**
 * UTF-8 byte bound on a retained crash summary. Frida's summary is a
 * one-line description of the crash (the full report is not copied), and it
 * is returned with every status reply for the session, so it uses
 * the same fixed 4096-byte bound as REA's other retained Frida provider text
 * rather than a setting. A cut summary is reported as truncated.
 */
export const FRIDA_CRASH_SUMMARY_MAX_BYTES = 4096;

export interface FridaDetachmentOutput {
  readonly reason: string;
  readonly crash_summary?: string;
  readonly crash_summary_truncated?: boolean;
}

/** The provider's detach facts in output form; absent while attached. */
export const fridaDetachmentOutput = (
  detachment:
    | {
        readonly reason: string;
        readonly crashSummary?: {
          readonly text: string;
          readonly truncated: boolean;
        };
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
            : {
                crash_summary: detachment.crashSummary.text,
                crash_summary_truncated: detachment.crashSummary.truncated,
              }),
        },
      };

/** Session identity and state shared by start, status and one-shot observations. */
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

/** Canonical captured facts; message payload meanings remain caller-defined. */
export const fridaSessionStatusSchema = fridaSessionObservationSchema.extend({
  scripts: z.array(
    z.strictObject({ script_id: z.string().uuid(), name: z.string() }),
  ),
  // Evidence validates JSON payloads; status views validate only this envelope.
  messages: z.array(z.unknown()),
  messages_truncated: z.boolean(),
});
