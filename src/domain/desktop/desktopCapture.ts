import { z } from "zod";

import { partitionPoint } from "../../kernel/partitionPoint.js";
import { slashPrefixes } from "../../kernel/slashPrefixes.js";
import { compareUtf16Strings } from "../canonicalOrdering.js";
import { runtimeFile } from "./runtimeFiles.js";
import {
  relativeHomePath,
  titleMatcher,
  type DesktopRoleFacts,
} from "./stateRoles.js";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
const milliseconds = z.int().min(0);

export const desktopFileFactsSchema = z.strictObject({
  type: z.enum(["file", "directory", "symlink", "other"]),
  size: z.int().min(0),
  mode: z.int().min(0),
  mtime_ns: z.string().regex(/^-?\d+$/u),
  sha256: sha256.nullable(),
});
export type DesktopFileFacts = z.infer<typeof desktopFileFactsSchema>;

export const desktopStateChangeSchema = z.strictObject({
  path: z.string().min(1),
  kind: z.enum(["created", "modified", "deleted", "type_changed"]),
  before: desktopFileFactsSchema.nullable(),
  after: desktopFileFactsSchema.nullable(),
  in_state_directory: z.boolean(),
  opened_by_application: z.boolean(),
});
export type DesktopStateChange = z.infer<typeof desktopStateChangeSchema>;

export const desktopRetainedFileSchema = z.strictObject({
  path: z.string().min(1),
  sha256,
  size: z.int().min(0),
});

export const desktopCheckpointSchema = z.strictObject({
  name: z.string().min(1),
  trigger: z.enum(["baseline", "request", "stop", "exit"]),
  at_ms: milliseconds,
  entries: z.int().min(0),
  truncated: z.boolean(),
  unreadable_directories: z.int().min(0),
  unchecked_paths: z.int().min(0).optional(),
  unconfirmed_changes: z.int().min(0),
  changes: z.array(desktopStateChangeSchema),
  retained: z.array(desktopRetainedFileSchema),
});
export type DesktopCheckpoint = z.infer<typeof desktopCheckpointSchema>;

export const MAX_ACKNOWLEDGED_FILES = 10;

export const desktopCaptureEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("window_open") }),
  z.strictObject({
    kind: z.literal("checkpoint"),
    name: z.string().min(1),
    trigger: desktopCheckpointSchema.shape.trigger,
    at_ms: milliseconds,
    entries: z.int().min(0),
    changes: z.int().min(0),
    retained_files: z.int().min(0),
    retained_bytes: z.int().min(0),
    changed_files: z
      .array(z.string().min(1))
      .max(MAX_ACKNOWLEDGED_FILES)
      .optional(),
    more_changed_files: z.int().min(0).optional(),
  }),
  z.strictObject({
    kind: z.literal("checkpoint_refused"),
    name: z.string(),
    reason: z.string().min(1),
  }),
]);
export type DesktopCaptureEvent = z.infer<typeof desktopCaptureEventSchema>;

export const desktopCaptureProgressSchema = z.strictObject({
  rea_progress: z.strictObject({
    phase: z.literal("desktop_capture"),
    message: z.string(),
    event: desktopCaptureEventSchema.optional(),
  }),
});
export type DesktopCaptureProgress = z.infer<
  typeof desktopCaptureProgressSchema
>;

export const captureProgressEvent = (
  line: string,
): DesktopCaptureEvent | undefined =>
  desktopCaptureProgressSchema.parse(JSON.parse(line)).rea_progress.event;

export const checkpointTaken = (
  checkpoint: DesktopCheckpoint,
  home: string,
  selectedPaths: DesktopRoleFacts["selections"] = [],
  titles: readonly string[] = [],
): Extract<DesktopCaptureEvent, { kind: "checkpoint" }> => {
  const relative = (path: string) => relativeHomePath(path, home) ?? path;
  const selected = new Set(selectedPaths.map(({ physical }) => physical));
  const namedInTitle = titleMatcher(home, titles, selectedPaths);
  const singleRootPrefix =
    selectedPaths.length === 1
      ? selectedPaths[0]?.physical.concat("/")
      : undefined;
  const rank = (change: DesktopStateChange): number => {
    if (namedInTitle(change.path)) return 0;
    if (selected.has(change.path)) return 1;
    if (runtimeFile(relative(change.path)) !== undefined) return 6;
    if (change.opened_by_application) return 2;
    const underSelectedFolder =
      singleRootPrefix === undefined
        ? selected.size > 0 &&
          slashPrefixes(change.path).some((prefix) => selected.has(prefix))
        : change.path.startsWith(singleRootPrefix);
    if (underSelectedFolder) return 3;
    return change.in_state_directory ? 4 : 5;
  };
  const files: { path: string; rank: number }[] = [];
  const compareTo = (
    kept: (typeof files)[number],
    priority: number,
    path: string,
  ) => kept.rank - priority || compareUtf16Strings(kept.path, path);
  let fileCount = 0;
  for (const change of checkpoint.changes) {
    if ((change.after ?? change.before)?.type === "directory") continue;
    fileCount++;
    const path = change.path;
    const priority = rank(change);
    const last = files[MAX_ACKNOWLEDGED_FILES - 1];
    if (last !== undefined && compareTo(last, priority, path) <= 0) continue;
    const position = partitionPoint(
      files.length,
      (index) => compareTo(files[index]!, priority, path) <= 0,
    );
    files.splice(position, 0, { path, rank: priority });
    if (last !== undefined) files.pop();
  }
  return {
    kind: "checkpoint",
    name: checkpoint.name,
    trigger: checkpoint.trigger,
    at_ms: checkpoint.at_ms,
    entries: checkpoint.entries,
    changes: checkpoint.changes.length,
    retained_files: checkpoint.retained.length,
    retained_bytes: checkpoint.retained.reduce(
      (sum, file) => sum + file.size,
      0,
    ),
    changed_files: files.map(({ path }) => relative(path)),
    more_changed_files: fileCount - files.length,
  };
};

const desktopEntrySchema = z.strictObject({
  id: z.string().nullable(),
  path: z.string().min(1),
  name: z.string().nullable(),
  exec: z.string().nullable(),
  icon: z.string().nullable(),
  startup_wm_class: z.string().nullable(),
  categories: z.array(z.string()),
  mime_types: z.array(z.string()),
  terminal: z.boolean(),
});

const aptSigningKeySchema = z.strictObject({
  path: z.string().min(1),
  sha256,
  format: z.enum(["binary", "armored"]),
  fingerprint: z.string().min(1),
});

const aptRepositorySchema = z.strictObject({
  source: z.string().min(1),
  sources_file: z.string().nullable(),
  uri: z.string().nullable(),
  repo_uri: z.string().min(1).optional(),
  uri_credentials_removed: z.boolean().optional(),
  suite: z.string().nullable(),
  repo_suite: z.string().min(1).optional(),
  components: z.array(z.string()),
  repo_components: z.array(z.string()).optional(),
  architectures: z.array(z.string()).optional(),
  release: z.string().nullable().optional(),
  signing_key: aptSigningKeySchema.nullable(),
  signing_key_reason: z.string().optional(),
  supplies: z.array(z.string()).optional(),
});
export type AptRepository = z.infer<typeof aptRepositorySchema>;

const packageFileSchema = z.strictObject({
  name: z.string().regex(/^(?!\.\.?$)[^/\0]+$/u),
  sha256,
  size: z.int().min(0),
  package: z.string().min(1),
  version: z.string().min(1),
  architecture: z.string().min(1),
  depends: z.array(z.string()),
  pre_depends: z.array(z.string()),
  dependency_providers: z.record(z.string(), z.array(z.string())).optional(),
  dependency_providers_reason: z.string().optional(),
});
export type DesktopPackageFile = z.infer<typeof packageFileSchema>;

const packageSchema = z.strictObject({
  kind: z.enum(["deb", "snap", "flatpak", "appimage", "unknown"]),
  name: z.string().nullable(),
  executable_package: z.string().optional(),
  executable_package_reason: z.string().optional(),
  version: z.string().nullable(),
  architecture: z.string().nullable(),
  sources: z.array(z.string()),
  source_origins: z.array(z.string().nullable()).optional(),
  package_lists_present: z.boolean().nullable(),
  apt_repositories: z.array(aptRepositorySchema).optional(),
  library_packages: z.array(z.string()).optional(),
  uninstallable_library_packages: z.array(z.string()).optional(),
  missing_libraries: z.array(z.string()).optional(),
  unpackaged_libraries: z.array(z.string()).optional(),
  library_packages_reason: z.string().optional(),
  package_file: packageFileSchema.optional(),
  package_file_reason: z.string().optional(),
});

export const desktopApplicationInventorySchema = z.strictObject({
  desktop_entry: desktopEntrySchema.nullable(),
  argv: z.array(z.string()).min(1),
  working_directory: z.string().min(1),
  application_working_directory: z.string().min(1).optional(),
  executable: z.strictObject({
    path: z.string().min(1),
    resolved_path: z.string().nullable(),
    electron_markers: z.array(z.enum(["fuse-sentinel", "app-asar"])),
  }),
  package: packageSchema,
  state_directories: z.array(
    z.strictObject({
      path: z.string().min(1),
      exists_at_start: z.boolean().nullable(),
      existence_error: z.string().optional(),
    }),
  ),
});
export type DesktopApplicationInventory = z.infer<
  typeof desktopApplicationInventorySchema
>;
export type DesktopPackage = DesktopApplicationInventory["package"];

const windowSchema = z.strictObject({
  id: z.string().regex(/^0x[0-9a-f]+$/u),
  instance: z.string().nullable(),
  class: z.string().nullable(),
  titles: z.array(z.string()),
  pid: z.int().positive().nullable(),
  window_type: z.string().nullable(),
  application: z.boolean(),
  first_seen_ms: milliseconds,
  last_seen_ms: milliseconds,
});
export type DesktopWindow = z.infer<typeof windowSchema>;

const processSchema = z.strictObject({
  pid: z.int().positive(),
  parent_pid: z.int().min(0),
  command: z.string(),
  started_by_capture: z.boolean(),
  first_seen_ms: milliseconds,
  last_seen_ms: milliseconds,
});
export type DesktopProcess = z.infer<typeof processSchema>;

export const desktopSessionSchema = z.strictObject({
  started_at: z.iso.datetime(),
  duration_ms: milliseconds,
  end_reason: z.enum([
    "application_exited",
    "stop_requested",
    "time_limit",
    "cancelled",
  ]),
  launch_pid: z.int().positive(),
  exit: z
    .strictObject({ code: z.int().nullable(), signal: z.string().nullable() })
    .nullable(),
  first_window_ms: milliseconds.nullable(),
  window_match: z
    .strictObject({ class: z.string(), instance: z.string() })
    .nullable(),
  processes: z.array(processSchema),
  windows: z.array(windowSchema),
  opened_files: z.array(
    z.strictObject({ path: z.string().min(1), first_seen_ms: milliseconds }),
  ),
  stderr: z.string(),
  stderr_truncated: z.boolean(),
  cleanup: z.strictObject({
    verified: z.boolean(),
    reason: z.string().nullable(),
  }),
});
export type DesktopSession = z.infer<typeof desktopSessionSchema>;

export const desktopApplicationCaptureSchema = z.strictObject({
  host: z.strictObject({
    platform: z.literal("linux"),
    architecture: z.string().min(1),
    display: z.string().min(1),
    home: z.string().min(1),
    hostname: z.string().min(1).optional(),
    user: z.string().min(1).optional(),
  }),
  application: desktopApplicationInventorySchema,
  session: desktopSessionSchema,
  state: z.strictObject({
    roots: z.array(z.string().min(1)).min(1),
    content_roots: z.array(z.string().min(1)),
    baseline_non_files: z.array(
      z.strictObject({
        path: z.string().min(1),
        type: z.enum(["directory", "symlink", "other"]),
      }),
    ),
    state_directories: z.array(z.string().min(1)).optional(),
    selected_paths: z
      .array(
        z.strictObject({
          path: z.string().min(1),
          physical: z.string().min(1),
          kind: z.enum(["file", "directory"]).optional(),
        }),
      )
      .optional(),
    excluded: z.array(z.string().min(1)).optional(),
    checkpoints: z.array(desktopCheckpointSchema).min(1),
    content_files: z.int().min(0),
    content_bytes: z.int().min(0),
    omitted_content: z.array(
      z.strictObject({
        path: z.string().min(1),
        reason: z.enum([
          "too_large",
          "budget_exhausted",
          "changed_since_walk",
          "changed_during_read",
          "unreadable",
        ]),
      }),
    ),
    unretained_opened_directories: z.array(z.string().min(1)),
  }),
  limitations: z.array(z.string()),
});
export type DesktopApplicationCapture = z.infer<
  typeof desktopApplicationCaptureSchema
>;

export const RESERVED_CHECKPOINT_NAMES: ReadonlySet<string> = new Set([
  "baseline",
  "stop",
  "time-limit",
  "exit",
]);

export const checkpointNameRefusal = (
  name: string | undefined,
  taken: ReadonlySet<string>,
): string | undefined => {
  if (name === undefined) return undefined;
  if (name.length === 0) return "A checkpoint name cannot be empty.";
  if (RESERVED_CHECKPOINT_NAMES.has(name))
    return `The checkpoint name ${name} is reserved for the capture's own checkpoints.`;
  if (taken.has(name))
    return `A checkpoint named ${name} was already recorded.`;
  return undefined;
};

export const DESKTOP_CAPTURE_DEFAULTS = {
  maxDurationSeconds: 3600,
  maxEntries: 250_000,
  maxFileBytes: 64 * 1024 * 1024,
  maxContentBytes: 1024 * 1024 * 1024,
} as const;
