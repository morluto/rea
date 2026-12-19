import { appendToMapList } from "../../domain/appendToMapList.js";
import { partitionPoint } from "../../kernel/partitionPoint.js";
import { invalidAnalysisInputValue } from "../../domain/inputIssueProjection.js";
import type {
  DesktopApplicationCapture,
  DesktopStateChange,
} from "../../domain/desktop/desktopCapture.js";
import type {
  DesktopStatePath,
  StateEnds,
} from "../../domain/desktop/desktopState.js";
import { isWithinAny } from "../../domain/desktop/desktopStateDiff.js";
import { SQLITE_SIDECARS } from "../../domain/desktop/stateFormats.js";

type Version = DesktopStatePath["versions"][number];

export interface CheckpointSelection {
  readonly seed?: string | undefined;
  readonly end?: string | undefined;
}

export const selectStateEnds = (
  checkpoints: readonly string[],
  selection: CheckpointSelection,
  operation: string,
): StateEnds => {
  const refuse = (field: string, userMessage: string) =>
    invalidAnalysisInputValue(operation, [field], userMessage, {
      remediationAction:
        "Name a checkpoint inspect-desktop-application-state lists, with the end at or after the seed.",
      conformsToInputContract: true,
    });
  const position = (
    field: string,
    name: string | undefined,
    fallback: number,
  ) => {
    if (name === undefined) return fallback;
    const found = checkpoints.flatMap((candidate, index) =>
      candidate === name ? [index] : [],
    );
    if (found.length === 1) return found[0] ?? fallback;
    const count =
      found.length === 0
        ? "no checkpoint"
        : `${String(found.length)} checkpoints`;
    throw refuse(
      field,
      `The capture has ${count} named ${JSON.stringify(name)}; its checkpoints are ${checkpoints.join(", ")}.`,
    );
  };
  const seed = position("seed_checkpoint", selection.seed, 0);
  const end = position("end_checkpoint", selection.end, checkpoints.length - 1);
  if (end < seed)
    throw refuse(
      "end_checkpoint",
      `The end checkpoint ${checkpoints[end] ?? ""} was taken before the seed checkpoint ${checkpoints[seed] ?? ""}.`,
    );
  return { seed, end };
};

type ChangeIndex = ReadonlyMap<
  string,
  readonly { readonly index: number; readonly change: DesktopStateChange }[]
>;

export interface StateIndex {
  readonly changes: ChangeIndex;
  readonly baseline: ReadonlyMap<string, string>;
  readonly baselineNonFiles: ReadonlyMap<
    string,
    "directory" | "symlink" | "other"
  >;
  readonly omitted: ReadonlySet<string>;
  readonly contentRoots: readonly string[];
  readonly excluded: readonly string[];
  readonly checkpoints: number;
  /** Latest incomplete walk through each checkpoint, or -1 if all were complete. */
  readonly incompleteThrough: readonly number[];
}

export const indexState = (
  capture: DesktopApplicationCapture,
  selectedPaths?: readonly string[],
): StateIndex => {
  const relatedPaths =
    selectedPaths === undefined
      ? undefined
      : new Set(
          selectedPaths.flatMap((path) => [
            path,
            ...SQLITE_SIDECARS.map(({ suffix }) => `${path}${suffix}`),
          ]),
        );
  const changes = new Map<
    string,
    { readonly index: number; readonly change: DesktopStateChange }[]
  >();
  const incompleteThrough: number[] = [];
  let lastIncomplete = -1;
  capture.state.checkpoints.forEach((checkpoint, position) => {
    for (const change of checkpoint.changes)
      if (relatedPaths === undefined || relatedPaths.has(change.path))
        appendToMapList(changes, change.path, { index: position, change });
    if (
      checkpoint.truncated ||
      checkpoint.unreadable_directories > 0 ||
      checkpoint.unchecked_paths !== 0 ||
      checkpoint.unconfirmed_changes > 0
    )
      lastIncomplete = position;
    incompleteThrough.push(lastIncomplete);
  });
  const first = capture.state.checkpoints[0];
  const baseline = new Map<string, string>();
  for (const { path, sha256 } of first?.retained ?? [])
    if (relatedPaths === undefined || relatedPaths.has(path))
      baseline.set(path, sha256);
  const complete =
    first !== undefined &&
    !first.truncated &&
    first.unreadable_directories === 0 &&
    first.unchecked_paths === 0 &&
    capture.state.excluded !== undefined;
  return {
    changes,
    baseline,
    baselineNonFiles: new Map(
      capture.state.baseline_non_files.map(({ path, type }) => [path, type]),
    ),
    omitted: new Set(capture.state.omitted_content.map((entry) => entry.path)),
    contentRoots: complete ? capture.state.content_roots : [],
    excluded: capture.state.excluded ?? [],
    checkpoints: capture.state.checkpoints.length,
    incompleteThrough,
  };
};

const baselinePresence = (
  path: string,
  first: DesktopStateChange | undefined,
  index: StateIndex,
): boolean | null => {
  if (index.baseline.has(path)) return true;
  if (first !== undefined) return first.before?.type === "file";
  if (index.omitted.has(path)) return true;
  return isWithinAny(path, index.contentRoots) &&
    !isWithinAny(path, index.excluded)
    ? false
    : null;
};

export const observedFileAt = (
  path: string,
  position: number,
  index: StateIndex,
): { readonly present: boolean | null; readonly sha256: string | null } => {
  const changes = index.changes.get(path) ?? [];
  const latest =
    changes[
      partitionPoint(
        changes.length,
        (middle) => changes[middle]!.index <= position,
      ) - 1
    ];
  const changedAt = latest?.index ?? 0;
  const incompleteAt =
    index.incompleteThrough[
      Math.min(Math.floor(position), index.checkpoints - 1)
    ] ?? -1;
  if (incompleteAt > changedAt) return { present: null, sha256: null };
  if (latest !== undefined && changedAt > 0) {
    const { after } = latest.change;
    const present =
      after === null ? false : after.type === "file" ? true : null;
    return { present, sha256: present ? (after?.sha256 ?? null) : null };
  }

  const first = changes[0];
  const baselineChange =
    first !== undefined && (index.incompleteThrough[first.index - 1] ?? -1) < 0
      ? first.change
      : undefined;
  const hasNonFile = (candidate: string): boolean => {
    let current = candidate;
    while (true) {
      const type = index.baselineNonFiles.get(current);
      if (type !== undefined && (current === candidate || type !== "directory"))
        return true;
      const parent = current.slice(0, Math.max(1, current.lastIndexOf("/")));
      if (parent === current) return false;
      current = parent;
    }
  };
  const present = hasNonFile(path)
    ? null
    : baselineChange?.before !== undefined &&
        baselineChange.before !== null &&
        baselineChange.before.type !== "file"
      ? null
      : baselinePresence(path, baselineChange, index);
  return { present, sha256: index.baseline.get(path) ?? null };
};

export const pathVersions = (
  capture: DesktopApplicationCapture,
  path: string,
  index: StateIndex,
): Version[] => {
  const checkpoints = capture.state.checkpoints;
  const own = index.changes.get(path) ?? [];
  const byIndex = new Map(own.map((entry) => [entry.index, entry.change]));
  let presence = baselinePresence(path, own[0]?.change, index);
  let sha256 = index.baseline.get(path) ?? null;
  const positions = [
    ...new Set(
      [
        path,
        ...SQLITE_SIDECARS.map(({ suffix }) => `${path}${suffix}`),
      ].flatMap((name) =>
        (index.changes.get(name) ?? []).map((entry) => entry.index),
      ),
    ),
  ]
    .filter((position) => position > 0)
    .sort((left, right) => left - right);
  const versions: Version[] = [];
  for (const position of [0, ...positions]) {
    const change = position === 0 ? undefined : byIndex.get(position);
    if (change !== undefined) {
      const file = change.after?.type === "file" ? change.after : undefined;
      presence = file !== undefined;
      sha256 = file?.sha256 ?? null;
    }
    const present =
      presence === true && (position === 0 || position < index.checkpoints);
    if (!present && versions.at(-1)?.present === false) continue;
    versions.push({
      checkpoint_index: position,
      checkpoint:
        checkpoints[position]?.name ??
        (position === 0 ? "baseline" : String(position)),
      present,
      sha256: present ? sha256 : null,
      format: null,
      view: null,
      view_error: null,
    });
  }
  return versions;
};

const isFileChange = ({ change }: { readonly change: DesktopStateChange }) =>
  change.before?.type === "file" || change.after?.type === "file";

export const hasStatePath = (index: StateIndex, path: string): boolean =>
  index.baseline.has(path) ||
  index.changes.get(path)?.some(isFileChange) === true;

export const statePaths = (index: StateIndex): readonly string[] => {
  const paths = new Set(index.baseline.keys());
  for (const [path, entries] of index.changes)
    if (entries.some(isFileChange)) paths.add(path);
  return [...paths].sort();
};
