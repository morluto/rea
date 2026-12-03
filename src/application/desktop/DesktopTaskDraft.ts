import { unknownTarget } from "../../domain/targetIdentity.js";
import type { DesktopViewPolicyInput } from "../../domain/desktop/desktopViewPolicy.js";
import { AnalysisError } from "../../domain/analysisErrorBase.js";
import { exportedStateFiles } from "../../domain/desktop/appExport.js";
import { DRAFT_PROMPT } from "../../domain/desktop/appTask.js";
import {
  withheldFiles,
  type WithholdSelection,
} from "../../domain/desktop/appWithheld.js";
import {
  AnalysisInputError,
  cancelledBy,
} from "../../domain/analysisErrorCore.js";
import { draftTaskFiles } from "../../domain/desktop/appTaskDraft.js";
import { draftNotes } from "../../domain/desktop/appTaskDraftNotes.js";
import { desktopApplicationStateSchema } from "../../domain/desktop/desktopState.js";
import { isWithinAny } from "../../domain/desktop/desktopStateDiff.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import type { JsonValue } from "../../domain/jsonValue.js";
import {
  inspectDesktopApplicationState,
  readDesktopCapture,
  type DesktopStateReaders,
} from "./DesktopApplicationState.js";
import {
  DESKTOP_PROVIDER,
  desktopOperationFailure,
} from "./DesktopCaptureRefusals.js";
import { exportEnvironmentName } from "./DesktopExportInstall.js";
import {
  selectStateEnds,
  type CheckpointSelection,
} from "./DesktopStateVersions.js";

const OPERATION = "describe_desktop_application_task";

const DRAFT_LIMITATIONS = [
  "Files are those under the paths the export owns, whose state differs between the seed and end checkpoints, by default the capture's first and last; data/get serves nothing else.",
  "Suggested checks, values, guards and views cover documents, or the app's own state when no document changed; each check is derived from the net change and is a starting point, not a task.",
  "Values cover XML, archives, JSON and key files: at most 20 entries and 8 KB a file and 24 KB a draft, each value cut at 600 characters (values_cut says when any is left out).",
  "Views longer than 200 items or strings longer than 2,000 characters are cut here (view_cut); inspect-desktop-application-state shows every view whole.",
];

/** Checks with ids `PREFIX-1`, `PREFIX-2` and on, in order. */
const numbered = <Check extends object>(
  prefix: string,
  checks: readonly Check[],
) =>
  checks.map((check, index) => ({
    id: `${prefix}-${String(index + 1)}`,
    ...check,
  }));

/** Which checkpoints a draft reads, and which files it leaves out as withheld sign-in state. */
export type DraftSelection = CheckpointSelection & {
  readonly withhold?: WithholdSelection | undefined;
};

const draft = async (
  folder: string,
  readers: DesktopStateReaders,
  signal: AbortSignal | undefined,
  selection: DraftSelection,
  viewPolicy: DesktopViewPolicyInput | undefined,
): Promise<Evidence> => {
  const source = await readDesktopCapture(folder, signal);
  const { evidence, capture } = source;
  const stateEvidence = await inspectDesktopApplicationState(
    source,
    readers,
    signal,
    { viewPolicy },
  );
  if (stateEvidence instanceof AnalysisError) throw stateEvidence;
  const state = desktopApplicationStateSchema.parse(
    stateEvidence.normalized_result,
  );
  const { checkpoints } = state.capture;
  const ends = selectStateEnds(checkpoints, selection, OPERATION);
  const { files, dconf, paths, homePath, isLeftOut } = exportedStateFiles(
    capture,
    state,
  );
  const withheld = withheldFiles(
    capture.state.checkpoints,
    homePath,
    paths,
    selection.withhold ?? {},
  );
  if (!withheld.ok)
    throw new AnalysisInputError(OPERATION, {
      userMessage: `REA cannot withhold the sign-in state: ${withheld.error}.`,
      remediationAction:
        "Take the step the refusal names: mark the missing or misordered sign-in checkpoint, capture again when a walk may have missed a file, or name only captured paths under the app's home directory. Then draft the task again.",
      conformsToInputContract: true,
    });
  const held = (home: string) => isWithinAny(home, withheld.value);
  const drafted = draftTaskFiles(
    files,
    (home) => isWithinAny(home, paths) && !held(home),
    ends,
    isLeftOut,
  );
  const covered = (index: number) => {
    const point = capture.state.checkpoints[index];
    return (
      point !== undefined &&
      !point.truncated &&
      point.unreadable_directories === 0 &&
      point.unchecked_paths === 0 &&
      point.unconfirmed_changes === 0
    );
  };
  const notes = draftNotes(files, {
    drafted,
    owned: paths,
    dconf,
    ends,
    checkpoints,
    observed: Array.from(
      { length: ends.end - ends.seed + 1 },
      (_, offset) => ends.seed + offset,
    ).every(covered),
  });
  const environment = exportEnvironmentName(capture, undefined);
  const result = {
    effective_view_policy: state.effective_view_policy,
    application: {
      environment,
      title: capture.application.desktop_entry?.name ?? environment,
      window_class: capture.session.window_match?.class ?? null,
    },
    owned_paths: [...paths],
    checkpoints: {
      baseline: checkpoints[ends.seed],
      final: checkpoints[ends.end],
    },
    files: drafted.map(
      ({ file, role, baseline, final, change, values, values_cut }) => ({
        file,
        role,
        baseline,
        final,
        change,
        values,
        values_cut,
      }),
    ),
    task: {
      name: "change",
      prompt: DRAFT_PROMPT,
      checks: numbered(
        "check",
        drafted.flatMap((file) => file.suggested),
      ),
    },
    guards: numbered(
      "guard",
      drafted.flatMap((file) => file.guards),
    ),
    notes,
    withheld_files: [...files.keys()]
      .filter((home) => isWithinAny(home, paths) && held(home))
      .sort(),
  } as unknown as JsonValue;
  if (signal?.aborted === true) throw cancelledBy(OPERATION, signal);
  return createEvidence(unknownTarget("not-observed"), DESKTOP_PROVIDER, {
    predicateType: "rea.desktop-application-task-draft",
    operation: OPERATION,
    parameters: {
      capture_evidence_id: evidence.evidence_id,
      seed_checkpoint: selection.seed ?? null,
      end_checkpoint: selection.end ?? null,
      ...(stateEvidence.parameters.view_policy === undefined
        ? {}
        : { view_policy: stateEvidence.parameters.view_policy }),
    },
    result,
    confidence: "inferred",
    authority: "analyst-inference",
    limitations: [...DRAFT_LIMITATIONS, ...capture.limitations],
  });
};

/**
 * Describe how a capture's files changed between the seed and end
 * checkpoints, with a task draft an agent completes and passes to the export.
 */
export const draftDesktopApplicationTask = async (
  folder: string,
  readers: DesktopStateReaders,
  signal?: AbortSignal,
  selection: DraftSelection = {},
  viewPolicy?: DesktopViewPolicyInput,
): Promise<Evidence | AnalysisError> => {
  try {
    return await draft(folder, readers, signal, selection, viewPolicy);
  } catch (cause: unknown) {
    return desktopOperationFailure(
      cause,
      signal,
      OPERATION,
      "Desktop task draft",
    );
  }
};
