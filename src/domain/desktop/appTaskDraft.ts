import { countValues } from "../valueCounts.js";
import { boundedList } from "../boundedList.js";
import { ellipsisExcerpt } from "../excerpt.js";
import type { JsonValue } from "../jsonValue.js";
import { isTimestamp, type DesktopTaskCheckInput } from "./appTask.js";
import { passesWithoutFile } from "./appTaskChecks.js";
import {
  decisive,
  generatedValue,
  isLikeDefault,
  jsonCounts,
  jsonRemovals,
  ownNamesUnreadOtherwise,
  positionalNotes,
  recordGuards,
} from "./appTaskDraftJson.js";
import { outermostBy } from "./appTaskDraftSteps.js";
import {
  fileNotes,
  generatedReferenceNotes,
  readAsTextNotes,
  type FileNote,
} from "./appTaskDraftFileNotes.js";
import { addedLineChecks, lineGuards } from "./appTaskDraftLineGuards.js";
import {
  innermost,
  namedDraft,
  type NamedFacts,
  type NamedOptions,
} from "./appTaskDraftNamed.js";
import { ARCHIVE, presenceValues, XML_FILE } from "./appTaskDraftTree.js";
import { rowSuggestions } from "./appTaskDraftRows.js";
import {
  draftValues,
  oneEnd,
  withinDraftBudget,
  type DraftValue,
} from "./appTaskDraftValues.js";
import {
  versionAt,
  type DesktopStatePath,
  type StateEnds,
} from "./desktopState.js";
import {
  diffNamedMembers,
  diffStateViews,
  keyEntryPointer,
  type DesktopStateDifference,
  type GeneratedRecordIds,
} from "./stateChanges.js";
import { DRAFT_VIEW_CHARS } from "./valueCuts.js";
import { withPairingCache } from "./memberPairing.js";
import { withSiblingCache } from "./appTaskDraftAdded.js";
import { resolvePointer, withPointerCache } from "./viewPointer.js";
import { textViewLines } from "./desktopTextSyntax.js";
import { isRecord } from "../../kernel/isRecord.js";

type Version = DesktopStatePath["versions"][number];
type Suggestion = DesktopTaskCheckInput;

const MAX_SUGGESTIONS = 10;
const MAX_ITEMS = 200;
const MAX_CHARS = DRAFT_VIEW_CHARS;
const LIMIT = { suggestions: MAX_SUGGESTIONS, chars: MAX_CHARS };

const versions = (baseline: Version, final: Version) => ({
  baseline: baseline.view,
  final: final.view,
});

const bounded = (value: JsonValue) => {
  let cut = false;
  const keep = <Item>(items: readonly Item[]) => {
    const kept = boundedList(items, MAX_ITEMS);
    cut ||= kept.omitted > 0;
    return kept.items;
  };
  const visit = (node: JsonValue): JsonValue => {
    if (typeof node === "string" && node.length > MAX_CHARS) {
      cut = true;
      return ellipsisExcerpt(node, MAX_CHARS);
    }
    if (Array.isArray(node)) return keep(node).map(visit);
    if (!isRecord(node)) return node;
    return Object.fromEntries(
      keep(Object.entries(node)).map(([key, item]) => [key, visit(item)]),
    );
  };
  return { value: value === null ? null : visit(value), cut };
};

const draftVersion = (version: Version, withView: boolean) => {
  const { value, cut } = bounded(withView ? version.view : null);
  return {
    checkpoint: version.checkpoint,
    present: version.present,
    format: version.format,
    ...(withView ? { view: value, view_cut: cut } : {}),
    view_error: version.view_error,
  };
};

const linesOf = (version: Version) =>
  version.present ? textViewLines(version.view) : [];

const sharedLineCounts = (
  before: ReadonlyMap<string, number>,
  after: ReadonlyMap<string, number>,
) =>
  [...after]
    .filter(([line, n]) => before.has(line) && before.get(line) !== n)
    .map(([line, n]) => ({ line, baseline: before.get(line) ?? 0, final: n }));

const wholeLineChecks = (
  file: string,
  lines: readonly string[],
  counts: ReadonlyMap<string, number> | undefined,
  slots: number,
): Suggestion[] => {
  const present: string[] = [];
  const checks: Suggestion[] = [];
  const countSlots = lines.length <= slots ? slots : slots - 1;
  for (const line of lines) {
    const equals = counts?.get(line) ?? 0;
    if (equals > 1 && /\p{L}/u.test(line) && checks.length < countSlots)
      checks.push({ kind: "line_count", file, exact: line, equals });
    else present.push(line);
  }
  if (present.length > 0)
    checks.unshift({ kind: "lines_present", file, lines: present });
  return checks;
};

const bulkEditKeepsSharedLines = (
  shorter: readonly string[],
  longer: readonly string[],
  longerCounts: ReadonlyMap<string, number>,
): boolean => {
  if (longer.length - shorter.length <= MAX_SUGGESTIONS) return false;
  let next = 0;
  for (const line of shorter) {
    if (!longerCounts.has(line)) continue;
    const match = longer.indexOf(line, next);
    if (match === -1) return false;
    next = match + 1;
  }
  return shorter.length === 0 || next > 0;
};

const sampleAddedLines = (
  added: readonly string[],
  slots: number,
): string[] => {
  const lines = added.filter(
    (line) => line.length <= MAX_CHARS && line.trim() !== "",
  );
  if (lines.length <= slots) return lines;
  const step = (lines.length - 1) / (slots - 1);
  return Array.from({ length: slots }, (_, i) => lines[Math.round(i * step)]!);
};

const textSuggestions = (
  file: string,
  baseline: Version,
  final: Version,
): FileDraft => {
  const beforeLines = linesOf(baseline);
  const afterLines = linesOf(final);
  const before = countValues(beforeLines);
  const after = countValues(afterLines);
  const added = [...after.keys()].filter((line) => !before.has(line));
  const gone = [...before.keys()].filter((line) => !after.has(line));
  const truncated = [baseline, final].some(
    (version) => isRecord(version.view) && version.view.truncated === true,
  );
  const empty = isRecord(final.view) && final.view.line_count === 0;
  const equals = afterLines.length;
  const canListRemovals = !empty && gone.length <= MAX_SUGGESTIONS;
  const canListAdditions = added.length <= MAX_SUGGESTIONS;
  const shared = truncated
    ? []
    : sharedLineCounts(before, after).filter(({ line }) => /\p{L}/u.test(line));
  const limit = MAX_SUGGESTIONS - (baseline.present ? 0 : 1);
  const listRemovals = canListRemovals && gone.length > 0;
  const sampleSlots = limit - 1 - Number(listRemovals);
  const listed = canListAdditions
    ? added
    : !truncated && shared.length === 0
      ? sampleAddedLines(added, sampleSlots)
      : [];
  const gained =
    listed.length > 0
      ? addedLineChecks(
          file,
          { before: beforeLines, after: afterLines },
          { added: listed, counted: !truncated },
        )
      : { wholeLines: [], checks: [], notes: [] };
  const suggestions: Suggestion[] = [...gained.checks];
  const formatNotes = readAsTextNotes(file, afterLines);
  const unreadableAttributes = gained.notes.find(
    ({ code }) => code === "read_as_text",
  );
  const notes = [
    ...gained.notes.filter(({ code }) => code !== "read_as_text"),
    ...(unreadableAttributes !== undefined && formatNotes.length === 0
      ? [unreadableAttributes]
      : formatNotes.map((note) =>
          unreadableAttributes === undefined
            ? note
            : {
                ...note,
                message: `${note.message} ${unreadableAttributes.message}`,
              },
        )),
  ];
  const shorter = equals < beforeLines.length;
  const countRemovals = shorter && !canListRemovals;
  if (!truncated || empty) {
    if (listRemovals)
      suggestions.push({ kind: "lines_absent", file, lines: gone });
    for (const { line, final: n } of shared)
      suggestions.push({ kind: "line_count", file, exact: line, equals: n });
    if (countRemovals)
      suggestions.unshift({ kind: "line_count", file, contains: "", equals });
  }
  const slots = limit - suggestions.length;
  const counts = truncated ? undefined : after;
  suggestions.unshift(
    ...wholeLineChecks(file, gained.wholeLines, counts, slots),
  );
  if (!truncated && !countRemovals && suggestions.length < limit) {
    const unlistedAdditions =
      !canListAdditions &&
      (equals !== beforeLines.length || suggestions.length > 0);
    const bulkEdit = shorter
      ? bulkEditKeepsSharedLines(afterLines, beforeLines, before)
      : bulkEditKeepsSharedLines(beforeLines, afterLines, after);
    if (unlistedAdditions || bulkEdit)
      suggestions.unshift({ kind: "line_count", file, contains: "", equals });
  }
  return {
    ...NO_VALUES,
    suggested: suggestions,
    notes,
    guards: baseline.present ? lineGuards(file, beforeLines, afterLines) : [],
  };
};

interface FileDraft {
  readonly suggested: readonly Suggestion[];
  readonly values: readonly DraftValue[];
  readonly valuesCut: boolean;
  readonly guards: readonly Suggestion[];
  readonly facts?: NamedFacts;
  readonly notes?: readonly FileNote[];
}

const NO_VALUES = { values: [], valuesCut: false, guards: [] } as const;

const plainChange = (
  format: "json" | "keyfile",
  baseline: Version,
  final: Version,
  difference?: DesktopStateDifference,
) => {
  if (format === "json")
    return diffNamedMembers(baseline.view, final.view, "json");
  const change =
    difference ?? diffStateViews(format, baseline.view, final.view);
  return {
    ...change,
    added: change.added.map(keyEntryPointer),
    changed: change.changed.map(keyEntryPointer),
    removed: change.removed.map(keyEntryPointer),
  };
};

const plainValues = (
  change: ReturnType<typeof plainChange>,
  ends: ReturnType<typeof versions>,
) =>
  draftValues(change, {
    ends,
    listed: () => true,
    noise: () => undefined,
    format: () => "json",
    referenceRoots: () => [],
  });

const presenceOnly = (
  baseline: Version,
  final: Version,
): Pick<FileDraft, "values" | "valuesCut"> => {
  const created = !baseline.present;
  const format = (created ? final : baseline).format;
  const listed =
    format === "zip" || format === "xml"
      ? presenceValues(
          versions(baseline, final),
          format === "zip" ? ARCHIVE : XML_FILE,
          created,
        )
      : format === "json" || format === "keyfile"
        ? plainValues(
            oneEnd(plainChange(format, baseline, final), created),
            versions(baseline, final),
          )
        : { values: [], cut: false };
  return { values: listed.values, valuesCut: listed.cut };
};

const hasChildren = (value: JsonValue | undefined) =>
  Array.isArray(value)
    ? value.length > 0
    : isRecord(value) && Object.keys(value).length > 0;

type ChangedFile = ReturnType<typeof changedStateFiles>[number];

const valueSuggestions = (
  { home: file, baseline, final, change }: ChangedFile,
  options: NamedOptions,
): FileDraft => {
  const format = final.format;
  if (format === "zip" || format === "xml") {
    return namedDraft(
      file,
      versions(baseline, final),
      format === "zip" ? ARCHIVE : XML_FILE,
      options,
    );
  }
  if ((format !== "json" && format !== "keyfile") || !("added" in change))
    return { suggested: [], ...NO_VALUES };
  const pointer = (entry: string) =>
    format === "keyfile" ? keyEntryPointer(entry) : entry;
  const leaves = (entries: readonly string[]) =>
    format === "keyfile" ? entries : innermost(entries);
  const edits: Suggestion[] = [];
  const ends = versions(baseline, final);
  const added = new Set(change.added);
  const generatedReferences: string[] = [];
  for (const entry of leaves([...change.added, ...change.changed])) {
    const at = pointer(entry);
    const value = resolvePointer(final.view, at, format);
    const identity = options.generated(at, value);
    if (identity === "reference") generatedReferences.push(at);
    if (added.has(entry) && hasChildren(value)) continue;
    if (
      at !== "" &&
      value !== undefined &&
      !isTimestamp(value) &&
      identity === undefined &&
      !isLikeDefault(ends, added, at, value)
    )
      edits.push({ kind: "value_equals", file, pointer: at, value });
  }
  const listed = ownNamesUnreadOtherwise(edits);
  const removals =
    format === "keyfile"
      ? { checks: [], remaining: change.removed }
      : jsonRemovals(
          file,
          ends,
          outermostBy(change.removed, (entry) => entry),
        );
  listed.push(...removals.checks);
  for (const entry of removals.remaining) {
    const at = pointer(entry);
    if (at !== "") listed.push({ kind: "value_absent", file, pointer: at });
  }
  const suggestions = decisive(listed, ends);
  const { values, cut } = plainValues(
    plainChange(format, baseline, final, change),
    ends,
  );
  if (format === "keyfile")
    return { suggested: suggestions, values, valuesCut: cut, guards: [] };
  const counts = jsonCounts(file, change, ends);
  const suggested = [...suggestions, ...counts.checks];
  return {
    suggested,
    values,
    valuesCut: cut,
    guards: [
      // generation-cap: suggested checks an author picks among
      ...recordGuards(file, suggested.slice(0, MAX_SUGGESTIONS), ends, added),
      ...counts.guards,
    ],
    notes: [
      ...positionalNotes(file, suggested, final.view),
      ...generatedReferenceNotes(file, generatedReferences),
    ],
  };
};

const suggestedChecks = (
  changed: ChangedFile,
  options: NamedOptions,
): FileDraft => {
  const { home: file, baseline, final } = changed;
  if (!final.present)
    return {
      suggested: [{ kind: "file_absent", file }],
      ...NO_VALUES,
      ...presenceOnly(baseline, final),
    };
  const content: FileDraft =
    final.format === "text"
      ? textSuggestions(file, baseline, final)
      : !baseline.present
        ? { suggested: [], ...NO_VALUES, ...presenceOnly(baseline, final) }
        : final.format === "sqlite"
          ? {
              suggested: rowSuggestions(file, baseline, final, MAX_SUGGESTIONS),
              ...NO_VALUES,
            }
          : valueSuggestions(changed, options);
  // generation-cap: suggested checks an author picks among
  const suggested = content.suggested.slice(0, MAX_SUGGESTIONS);
  if (
    !baseline.present ||
    (suggested.length > 0 && suggested.every(passesWithoutFile))
  ) {
    if (suggested.length === MAX_SUGGESTIONS) suggested.pop();
    suggested.unshift({ kind: "file_present", file });
  }
  return { ...content, suggested };
};

const netChange = (
  baseline: Version,
  final: Version,
  generated: GeneratedRecordIds,
) => {
  if (baseline.checkpoint_index === final.checkpoint_index) return undefined;
  if (!baseline.present && !final.present) return undefined;
  if (
    baseline.present &&
    final.present &&
    final.format !== "sqlite" &&
    baseline.sha256 !== null &&
    baseline.sha256 === final.sha256
  )
    return undefined;
  if (!baseline.present) return { kind: "created" };
  if (!final.present) return { kind: "deleted" };
  if (
    baseline.view_error !== null ||
    final.view_error !== null ||
    baseline.format === null ||
    final.format === null
  )
    return { kind: "unreadable" };
  if (baseline.format !== final.format) return { kind: "format" };
  if (final.format === "binary") return { kind: "content" };
  const difference = diffStateViews(final.format, baseline.view, final.view, {
    named: true,
    generated,
  });
  const { added_count, removed_count, changed_count } = difference;
  if (added_count + removed_count + changed_count === 0)
    return difference.complete ? undefined : { kind: "content" };
  if (final.format !== "text") return difference;
  return {
    ...difference,
    added: [...new Set(difference.added)],
    removed: [...new Set(difference.removed)],
    line_counts: sharedLineCounts(
      countValues(linesOf(baseline)),
      countValues(linesOf(final)),
    ).slice(0, 100),
  };
};

export interface TaskDraftFile {
  readonly file: string;
  readonly role: DesktopStatePath["role"];
  readonly baseline: ReturnType<typeof draftVersion>;
  readonly final: ReturnType<typeof draftVersion>;
  readonly change: NonNullable<ReturnType<typeof netChange>>;
  readonly suggested: readonly Suggestion[];
  readonly values: readonly DraftValue[];
  readonly values_cut: boolean;
  readonly guards: readonly Suggestion[];
  readonly notes: readonly FileNote[];
}

export const changedStateFiles = (
  files: ReadonlyMap<string, DesktopStatePath>,
  ends: StateEnds,
  include: (home: string) => boolean = () => true,
) =>
  [...files]
    .filter(([home]) => include(home))
    .flatMap(([home, path]) => {
      const baseline = versionAt(path, ends.seed);
      const final = versionAt(path, ends.end);
      if (baseline === undefined || final === undefined) return [];
      const generated: GeneratedRecordIds = {
        fields: new WeakMap(),
        values: new Set(),
      };
      const change = netChange(baseline, final, generated);
      return change === undefined
        ? []
        : [{ home, path, baseline, final, change, generated }];
    })
    .sort((left, right) => (left.home < right.home ? -1 : 1));

const changeShape = (change: TaskDraftFile["change"], final: Version) => ({
  kind: "kind" in change ? change.kind : "values",
  complete: "complete" in change ? change.complete : undefined,
  format: final.format,
});

export const draftTaskFiles = (
  files: ReadonlyMap<string, DesktopStatePath>,
  served: (home: string) => boolean,
  ends: StateEnds,
  isLeftOut: (home: string) => boolean,
): readonly TaskDraftFile[] =>
  withPairingCache(() =>
    withSiblingCache(() =>
      draftTaskFilesWithin(files, served, ends, isLeftOut),
    ),
  );

const draftTaskFilesWithin = (
  files: ReadonlyMap<string, DesktopStatePath>,
  served: (home: string) => boolean,
  ends: StateEnds,
  isLeftOut: (home: string) => boolean,
): readonly TaskDraftFile[] => {
  const changed = changedStateFiles(files, ends, served);
  const considered = changed.filter(({ home }) => !isLeftOut(home));
  const role = considered.some(({ path }) => path.role === "document")
    ? "document"
    : "application_state";
  return withinDraftBudget(
    withPointerCache(() =>
      changed.map((item) => {
        const { home, path, baseline, final, change, generated } = item;
        const drafted = path.role === role && !isLeftOut(home);
        const shape = changeShape(change, final);
        const draft: FileDraft =
          drafted && shape.kind !== "unreadable" && shape.kind !== "format"
            ? suggestedChecks(item, {
                limit: LIMIT,
                document: role === "document",
                generated: generatedValue(generated, final.view, final.format),
              })
            : { suggested: [], ...NO_VALUES };
        return {
          file: home,
          role: path.role,
          baseline: draftVersion(baseline, drafted),
          final: draftVersion(final, drafted),
          change,
          suggested: draft.suggested,
          values: draft.values,
          values_cut: draft.valuesCut,
          guards: draft.guards,
          notes: drafted
            ? [...fileNotes(home, shape, draft.facts), ...(draft.notes ?? [])]
            : [],
        };
      }),
    ),
  );
};
