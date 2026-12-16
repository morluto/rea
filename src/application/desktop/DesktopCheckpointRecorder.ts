import type {
  DesktopCheckpoint,
  DesktopFileFacts,
} from "../../domain/desktop/desktopCapture.js";
import {
  diffDesktopStates,
  isWithinAny,
  type DesktopPathState,
  type DesktopWalk,
} from "../../domain/desktop/desktopStateDiff.js";
import type { CaptureContentStore } from "../../ports/CaptureContentStore.js";
import type { DesktopCaptureProvider } from "../../ports/DesktopApplicationSession.js";

/** Where each checkpoint walks and which paths count as application state. */
export interface CheckpointScope {
  readonly roots: readonly string[];
  readonly contentRoots: readonly string[];
  readonly stateDirectories: readonly string[];
  readonly excluded: readonly string[];
  readonly maxEntries: number;
}

const EMPTY_WALK: DesktopWalk = {
  entries: new Map(),
  listed: new Set(),
  roots: new Set(),
};

const fileFacts = (
  state: DesktopPathState,
  sha256: string | null,
): DesktopFileFacts => ({
  type: state.type,
  size: state.size,
  mode: state.mode,
  mtime_ns: state.mtime_ns,
  sha256,
});

const sameVersion = (left: DesktopPathState, right: DesktopPathState) =>
  left.size === right.size &&
  left.mtime_ns === right.mtime_ns &&
  left.inode === right.inode;

/** Walks, diffs and retains state for each checkpoint in turn. */
export class CheckpointRecorder {
  readonly checkpoints: DesktopCheckpoint[] = [];
  readonly baselineNonFiles: {
    path: string;
    type: "directory" | "symlink" | "other";
  }[] = [];
  /** Mount points any walk recorded without entering. */
  readonly mountPoints = new Set<string>();
  #previous: DesktopWalk = EMPTY_WALK;
  /** Digests keyed by path, valid only for the file version they were read from. */
  readonly #hashes = new Map<
    string,
    { readonly sha256: string; readonly state: DesktopPathState }
  >();
  openedFiles: ReadonlySet<string> = new Set();

  constructor(
    readonly scope: CheckpointScope,
    readonly store: CaptureContentStore,
    readonly walkHome: DesktopCaptureProvider["walkHome"],
  ) {}

  async #retain(
    path: string,
    state: DesktopPathState,
    retained: DesktopCheckpoint["retained"],
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    const outcome = await this.store.retain(path, state, signal);
    if (outcome.kind === "omitted") return null;
    retained.push({ path, sha256: outcome.sha256, size: outcome.size });
    return outcome.sha256;
  }

  async #changes(
    walk: DesktopWalk,
    retained: DesktopCheckpoint["retained"],
    signal: AbortSignal | undefined,
  ) {
    const { differences, unconfirmed } = diffDesktopStates(
      this.#previous,
      walk,
    );
    const changes: DesktopCheckpoint["changes"] = [];
    for (const { path, kind, before, after } of differences) {
      const known = this.#hashes.get(path);
      const beforeHash =
        known !== undefined &&
        before !== null &&
        sameVersion(known.state, before)
          ? known.sha256
          : null;
      const afterHash =
        after?.type === "file"
          ? await this.#retain(path, after, retained, signal)
          : null;
      changes.push({
        path,
        kind,
        before: before === null ? null : fileFacts(before, beforeHash),
        after: after === null ? null : fileFacts(after, afterHash),
        in_state_directory: isWithinAny(path, this.scope.stateDirectories),
        opened_by_application: this.openedFiles.has(path),
      });
    }
    return { changes, unconfirmed };
  }

  /** Walk the roots and record one checkpoint; the first one is the baseline. */
  async record(
    name: string,
    trigger: DesktopCheckpoint["trigger"],
    atMs: number,
    signal?: AbortSignal,
  ): Promise<DesktopCheckpoint> {
    const { roots, excluded, maxEntries, contentRoots } = this.scope;
    const walk = await this.walkHome(roots, excluded, maxEntries, signal);
    const nonFiles: typeof this.baselineNonFiles = [];
    const retained: DesktopCheckpoint["retained"] = [];
    let changes: DesktopCheckpoint["changes"] = [];
    let unconfirmed = 0;
    if (trigger === "baseline") {
      for (const [path, state] of walk.entries) {
        if (state.type !== "file") nonFiles.push({ path, type: state.type });
        if (state.type === "file" && isWithinAny(path, contentRoots))
          await this.#retain(path, state, retained, signal);
      }
    } else
      ({ changes, unconfirmed } = await this.#changes(walk, retained, signal));
    // Publish the walk and its digest index together after every retention succeeds.
    for (const { path } of changes) this.#hashes.delete(path);
    for (const { path, sha256 } of retained)
      this.#hashes.set(path, { sha256, state: walk.entries.get(path)! });
    for (const entry of nonFiles) this.baselineNonFiles.push(entry);
    for (const mountPoint of walk.mountPoints) this.mountPoints.add(mountPoint);
    this.#previous = walk;
    const checkpoint: DesktopCheckpoint = {
      name,
      trigger,
      at_ms: atMs,
      entries: walk.entries.size,
      truncated: walk.truncated,
      unreadable_directories: walk.unreadableDirectories,
      unchecked_paths: walk.uncheckedPaths,
      unconfirmed_changes: unconfirmed,
      changes,
      retained,
    };
    this.checkpoints.push(checkpoint);
    return checkpoint;
  }
}
