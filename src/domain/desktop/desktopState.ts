import { z } from "zod";

import { jsonValueSchema } from "../jsonValue.js";
import { desktopApplicationCaptureSchema } from "./desktopCapture.js";
import { desktopViewPolicyInputSchema } from "./desktopViewPolicy.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const format = z.enum([
  "text",
  "json",
  "keyfile",
  "xml",
  "sqlite",
  "dconf",
  "zip",
  "binary",
]);
const index = z.int().min(0);

export const DCONF_VIEW_FAILURE_KINDS = [
  "not-installed",
  "launch-failed",
  "exited",
  "descriptor-unavailable",
  "profile-write",
  "read-failed",
  "timeout",
  "output-limit",
  "memory-limit",
  "protocol",
  "runtime-exhausted",
  "resource-signal",
] as const;

const dconfViewFailureSchema = z.strictObject({
  kind: z.enum(DCONF_VIEW_FAILURE_KINDS),
  code: z.string().nullable(),
  exit_code: z.int().nullable(),
  command: z.string().nullable(),
  stderr: z.string().nullable(),
});

const versionSchema = z.strictObject({
  checkpoint_index: index,
  checkpoint: z.string().min(1),
  present: z.boolean(),
  sha256: sha256.nullable(),
  format: format.nullable(),
  compression: z.literal("gzip").optional(),
  view: jsonValueSchema.nullable(),
  view_error: z.string().nullable(),
  view_failure: dconfViewFailureSchema.optional(),
});

export type DconfViewFailure = z.infer<typeof dconfViewFailureSchema>;
export type DconfViewFailureKind = DconfViewFailure["kind"];

const changeSchema = z
  .strictObject({
    from_index: index,
    to_index: index,
    from: z.string().min(1),
    to: z.string().min(1),
    kind: z.enum([
      "created",
      "deleted",
      "lines",
      "values",
      "keys",
      "rows",
      "content",
      "format",
      "unreadable",
    ]),
    added: z.array(z.string()),
    removed: z.array(z.string()),
    changed: z.array(z.string()),
    added_count: z.int().min(0),
    removed_count: z.int().min(0),
    changed_count: z.int().min(0),
    complete: z.boolean(),
  })
  .refine(
    (change) =>
      !change.complete ||
      (change.kind !== "created" &&
        change.kind !== "deleted" &&
        change.kind !== "content" &&
        change.kind !== "format" &&
        change.kind !== "unreadable"),
    {
      message: "a change that does not enumerate entries cannot be complete",
      path: ["complete"],
    },
  );

export const desktopStatePathSchema = z.strictObject({
  path: z.string().min(1),
  home_path: z.string().nullable(),
  role: z.enum([
    "application_state",
    "document",
    "shared_desktop",
    "unrelated",
  ]),
  reasons: z.array(
    z.enum([
      "state_directory",
      "opened_by_application",
      "named_in_window_title",
      "selected_path",
      "dconf_application_keys",
      "desktop_service",
      "desktop_trash",
    ]),
  ),
  format: format.nullable(),
  versions: z.array(versionSchema).min(1),
  changes: z.array(changeSchema),
});
export type DesktopStatePath = z.infer<typeof desktopStatePathSchema>;

export interface StateEnds {
  readonly seed: number;
  readonly end: number;
}

export const versionAt = (
  path: DesktopStatePath,
  checkpoint: number,
): DesktopStatePath["versions"][number] | undefined =>
  path.versions.findLast((version) => version.checkpoint_index <= checkpoint);

export const desktopApplicationStateSchema = z.strictObject({
  effective_view_policy: desktopViewPolicyInputSchema.required(),
  capture: z.strictObject({
    evidence_id: z.string().min(1),
    home: z.string().min(1),
    checkpoints: z.array(z.string().min(1)).min(1),
    limitations: z.array(z.string()),
    omitted_content:
      desktopApplicationCaptureSchema.shape.state.shape.omitted_content,
  }),
  application_names: z.array(z.string()),
  paths: z.array(desktopStatePathSchema),
  limitations: z.array(z.string()),
});
export type DesktopApplicationState = z.infer<
  typeof desktopApplicationStateSchema
>;
