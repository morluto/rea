import { escapeJsonPointerToken } from "../jsonPointer.js";
import type { JsonValue } from "../jsonValue.js";
import { collapseWhitespace, type DesktopTaskCheckInput } from "./appTask.js";
import {
  attributeChecks,
  fieldChecks,
  recordChecks,
  type AddedContext,
} from "./appTaskDraftAdded.js";
import {
  attributeTextCheck,
  readsText,
  textAttributes,
} from "./appTaskDraftAttributeText.js";
import { draftCounts } from "./appTaskDraftCounts.js";
import { nestedRecordChecks } from "./appTaskDraftNested.js";
import { type generatedValue, jsonRemovals } from "./appTaskDraftJson.js";
import {
  generatedReferenceNotes,
  type FileNote,
} from "./appTaskDraftFileNotes.js";
import { draftGuards } from "./appTaskDraftGuards.js";
import {
  attributeKeyOf,
  changeNoise,
  inSplitDate,
  isStamp,
  type NoiseReason,
} from "./appTaskDraftNoise.js";
import {
  isObjectReset,
  passesOn,
  valueEqualsCheck,
} from "./appTaskDraftScalars.js";
import { isIdentifyingAttribute } from "./attributeRank.js";
import {
  wholeTextSuggestions,
  type WholeTextSuggestions,
} from "./appTaskDraftText.js";
import { draftValues, type DraftValue } from "./appTaskDraftValues.js";
import {
  diffNamedMembers,
  type DesktopStateDifference,
} from "./stateChanges.js";
import {
  pairMembers,
  pairedAtSeed,
  withSeedPairingCache,
} from "./memberPairing.js";
import { isXmlElement, locatePointer, resolvePointer } from "./viewPointer.js";
import {
  ARCHIVE,
  checkEntryFormat,
  completeJsonEntry,
  referenceRoots,
  valueFormat,
  type CheckTree,
} from "./appTaskDraftTree.js";
import { isRecord } from "../../kernel/isRecord.js";
import { slashPrefixes } from "../../kernel/slashPrefixes.js";

type Suggestion = DesktopTaskCheckInput;

export const innermost = (pointers: readonly string[]): readonly string[] => {
  if (pointers.length < 2) return pointers.slice();
  const parents = new Set<string>();
  const listed = new Set(pointers);
  for (const pointer of listed) {
    for (const prefix of slashPrefixes(pointer)) {
      if (listed.has(prefix)) parents.add(prefix);
    }
  }
  return pointers.filter((pointer) => !parents.has(pointer));
};

const byName = (view: JsonValue | null, pointer: string, tree: CheckTree) => {
  const located = locatePointer(
    view,
    pointer,
    valueFormat(tree, view, pointer),
  );
  return (
    located.kind !== "unresolved" &&
    located.byPosition.length === 0 &&
    !located.searched.some((array) => tree.arrayLeavesOut(view, array))
  );
};

const elementName = (value: JsonValue | undefined): string | undefined =>
  isXmlElement(value) ? value.name : undefined;

const isLayoutText = (
  tree: CheckTree,
  view: JsonValue | null,
  pointer: string,
  value: JsonValue | undefined,
) =>
  typeof value === "string" &&
  /^[ \t\r\n]*$/u.test(value) &&
  /\/children\/[^/]+$/u.test(pointer) &&
  tree.xml(view, pointer);

const positionalTags = (
  view: JsonValue | null,
  pointer: string,
  tree: CheckTree,
): string[] => {
  if (!tree.xml(view, pointer)) return [];
  const segments = pointer.split("/");
  return segments.flatMap((segment, index) => {
    if (segments[index - 1] !== "children" || !/^\d+$/u.test(segment))
      return [];
    const element = resolvePointer(
      view,
      segments.slice(0, index + 1).join("/"),
      valueFormat(tree, view, pointer),
    );
    return isXmlElement(element) ? [element.name] : [];
  });
};

export interface NamedFacts {
  readonly positional: number;
  readonly positionalTags: readonly string[];
  readonly long: readonly string[];
  readonly changes: number;
  readonly noise: number;
  readonly flagged: readonly string[];
}

export interface NamedDraft {
  readonly suggested: Suggestion[];
  readonly values: DraftValue[];
  readonly valuesCut: boolean;
  readonly guards: Suggestion[];
  readonly facts: NamedFacts;
  readonly notes?: readonly FileNote[];
}

const MAX_FLAGGED = 3;
const MAX_GUARDS = 4;

export interface NamedOptions {
  readonly generated: ReturnType<typeof generatedValue>;
  readonly limit: { readonly suggestions: number; readonly chars: number };
  readonly document: boolean;
}

interface CollectContext {
  readonly file: string;
  readonly ends: AddedContext["ends"];
  readonly tree: CheckTree;
  readonly limit: NamedOptions["limit"];
  readonly texts: WholeTextSuggestions;
  readonly noise: (pointer: string) => NoiseReason | undefined;
  readonly generated: NamedOptions["generated"];
  readonly generatedReferences: string[];
}

const isNoisy = (noise: CollectContext["noise"], check: Suggestion): boolean =>
  "pointer" in check && noise(check.pointer) !== undefined;

interface Collected {
  readonly context: CollectContext;
  readonly elements: Suggestion[];
  readonly values: Suggestion[];
  readonly noise: {
    readonly elements: Suggestion[];
    readonly values: Suggestion[];
  };
  readonly positional: {
    count: number;
    real: number;
    readonly tags: Set<string>;
  };
  readonly fieldLong: string[];
}

const named = (
  { context }: Collected,
  view: JsonValue | null,
  pointer: string,
) => byName(view, pointer, context.tree);

const unnamed = (
  collected: Collected,
  view: JsonValue | null,
  pointer: string,
) => {
  if (
    collected.context.texts.covers(pointer) ||
    locatePointer(
      view,
      pointer,
      valueFormat(collected.context.tree, view, pointer),
    ).byPosition.length === 0
  )
    return;
  collected.positional.count += 1;
  if (collected.context.noise(pointer) === undefined)
    collected.positional.real += 1;
  for (const tag of positionalTags(view, pointer, collected.context.tree))
    collected.positional.tags.add(tag);
};

const room = ({ context }: Collected, list: readonly Suggestion[]) =>
  list.length < context.limit.suggestions;

const take = (
  collected: Collected,
  kind: "elements" | "values",
  checks: readonly Suggestion[],
) => {
  const { noise, tree, ends, limit } = collected.context;
  let resets = 0;
  for (const check of checks) {
    const target = isNoisy(noise, check) ? collected.noise : collected;
    if (
      target === collected &&
      tree === ARCHIVE &&
      check.kind === "value_equals" &&
      isRecord(check.value) &&
      isObjectReset(
        resolveEndValue(tree, ends, "baseline", check.pointer),
        check.value,
      )
    ) {
      target.values.splice(resets, 0, check);
      resets += 1;
      if (target.values.length > limit.suggestions) target.values.pop();
    } else if (room(collected, target[kind])) target[kind].push(check);
  }
};

const resolveEndValue = (
  tree: CheckTree,
  ends: AddedContext["ends"],
  side: "baseline" | "final",
  pointer: string,
) =>
  resolvePointer(ends[side], pointer, valueFormat(tree, ends[side], pointer));

const equals = (
  collected: Collected,
  pointer: string,
  value: JsonValue | undefined,
) => {
  const { file, ends, tree, texts, noise } = collected.context;
  const list =
    noise(pointer) === undefined ? collected.values : collected.noise.values;
  const before = resolveEndValue(tree, ends, "baseline", pointer);
  const relaid =
    typeof value === "string" &&
    typeof before === "string" &&
    collapseWhitespace(value) === collapseWhitespace(before) &&
    /\/children\/[^/]+$/u.test(pointer) &&
    tree.xml(ends.final, pointer);
  const identity =
    valueFormat(tree, ends.final, pointer) === "json"
      ? collected.context.generated(pointer, value)
      : undefined;
  if (identity === "reference")
    collected.context.generatedReferences.push(pointer);
  if (
    !room(collected, list) ||
    texts.covers(pointer) ||
    value === undefined ||
    (isRecord(value) && Object.keys(value).length > 0) ||
    isStamp(value) ||
    identity !== undefined ||
    (tree.xml(ends.final, pointer) && inSplitDate(ends.final, pointer)) ||
    isLayoutText(tree, ends.final, pointer, value) ||
    relaid
  )
    return;
  const check = valueEqualsCheck(file, pointer, value, before);
  if (!named(collected, ends.final, pointer))
    unnamed(collected, ends.final, pointer);
  else if (!passesOn(check, before)) take(collected, "values", [check]);
};

const elementChecks = (
  collected: Collected,
  pointer: string,
  value: JsonValue,
): void => {
  const { file, ends, texts, tree } = collected.context;
  if (!isXmlElement(value) || inSplitDate(ends.final, pointer)) return;
  const added = {
    file,
    ends,
    named: (view: JsonValue | null, at: string) =>
      named(collected, view, at) && !tree.leavesOut(view, at),
    chars: collected.context.limit.chars,
    referenceRoots: () => referenceRoots(tree, ends.baseline),
    noisy: (at: string) => collected.context.noise(at) !== undefined,
    long: collected.fieldLong,
  };
  if (!named(collected, ends.final, `${pointer}/name`)) {
    const fields = fieldChecks(added, pointer, value);
    take(collected, "values", fields);
    if (fields.length === 0 && !texts.covers(pointer))
      unnamed(collected, ends.final, pointer);
    return;
  }
  if (texts.covers(pointer) || !room(collected, collected.elements)) return;
  const records = recordChecks(added, pointer, value);
  const own = [
    ...attributeChecks(added, pointer, value),
    ...(records.length > 0 ? records : fieldChecks(added, pointer, value)),
    ...nestedRecordChecks(
      {
        file,
        final: ends.final,
        named: (at) => added.named(ends.final, at),
        chars: added.chars,
        long: added.long,
      },
      pointer,
      value,
    ),
  ];
  take(
    collected,
    "elements",
    own.length > 0
      ? own
      : [
          {
            kind: "value_equals",
            file,
            pointer: `${pointer}/name`,
            value: value.name,
          },
        ],
  );
};

const addedChecks = (
  collected: Collected,
  pointer: string,
  value: JsonValue | undefined,
): void => {
  if (
    !room(collected, collected.elements) &&
    !room(collected, collected.values)
  )
    return;
  if (
    collected.context.tree.xml(collected.context.ends.final, pointer) &&
    isXmlElement(value)
  )
    elementChecks(collected, pointer, value);
  else if (collected.context.texts.covers(pointer)) return;
  else if (Array.isArray(value) && value.length > 0) {
    const { keys } = pairMembers(
      value,
      [],
      undefined,
      valueFormat(
        collected.context.tree,
        collected.context.ends.final,
        pointer,
      ),
    ).newer;
    value.forEach((item, index) =>
      addedChecks(
        collected,
        `${pointer}/${escapeJsonPointerToken(keys[index] ?? String(index))}`,
        item,
      ),
    );
  } else if (isRecord(value) && Object.keys(value).length > 0)
    for (const [key, item] of Object.entries(value))
      addedChecks(collected, `${pointer}/${escapeJsonPointerToken(key)}`, item);
  else equals(collected, pointer, value);
};

const removedCheck = (collected: Collected, pointer: string) => {
  const { file, ends, tree, texts } = collected.context;
  const before = resolveEndValue(tree, ends, "baseline", pointer);
  if (
    texts.covers(pointer) ||
    isLayoutText(tree, ends.baseline, pointer, before) ||
    tree.root(ends.baseline, pointer) !== pointer ||
    tree.root(ends.final, pointer) !== pointer
  )
    return;
  if (
    named(collected, ends.baseline, pointer) &&
    named(collected, ends.final, pointer)
  )
    take(collected, elementName(before) === undefined ? "values" : "elements", [
      { kind: "value_absent", file, pointer },
    ]);
  else unnamed(collected, ends.baseline, pointer);
};

const atSeed = (ends: AddedContext["ends"], owner: string) =>
  resolvePointer(ends.baseline, owner, "xml") ?? pairedAtSeed(ends, owner);

const renamedFrom = (collected: Collected, pointer: string) => {
  const { file, ends, tree } = collected.context;
  const key = attributeKeyOf(pointer) ?? "";
  const owner = pointer.split("/").slice(0, -2).join("/");
  const list = /^(?<list>.+\/children)\/[^/]+$/u.exec(owner)?.groups?.list;
  const before = atSeed(ends, owner);
  const old = isXmlElement(before) ? before.attributes[key] : undefined;
  if (
    !tree.xml(ends.baseline, owner) ||
    list === undefined ||
    !(owner.split("/").at(-1) ?? "").includes("][@") ||
    !isIdentifyingAttribute(key) ||
    /[=[\]]/u.test(key) ||
    !isXmlElement(before) ||
    typeof old !== "string" ||
    old.includes("][")
  )
    return;
  const at = `${list}/${escapeJsonPointerToken(`[name=${before.name}][@${key}=${old}]`)}`;
  const seed = locatePointer(ends.baseline, at, "xml");
  if (
    seed.kind === "value" &&
    seed.value === before &&
    locatePointer(ends.final, at, "xml").kind === "none" &&
    tree.root(ends.final, at) === at &&
    named(collected, ends.baseline, at) &&
    named(collected, ends.final, at)
  )
    take(collected, "values", [{ kind: "value_absent", file, pointer: at }]);
};

const collectChecks = (
  context: CollectContext,
  change: DesktopStateDifference,
): Collected & { readonly runs: ReturnType<typeof readsText> } => {
  const collected: Collected = {
    context,
    elements: [],
    values: [],
    noise: { elements: [], values: [] },
    positional: { count: 0, real: 0, tags: new Set() },
    fieldLong: [],
  };
  const { ends, tree } = context;
  const runs = attributeTexts(collected, xmlChange(change, ends, tree));
  for (const pointer of change.added.filter((at) => !runs(at, ends.final))) {
    const root = tree.root(ends.final, pointer);
    if (root !== undefined)
      addedChecks(collected, root, resolveEndValue(tree, ends, "final", root));
  }
  for (const pointer of innermost(change.changed))
    if (
      tree.root(ends.final, pointer) === pointer &&
      !runs(pointer, ends.final)
    ) {
      equals(collected, pointer, resolveEndValue(tree, ends, "final", pointer));
      if (context.noise(pointer) === undefined) renamedFrom(collected, pointer);
    }
  const removed = change.removed.filter((at) => !runs(at, ends.baseline));
  const readableJson = (view: JsonValue, list: string) =>
    completeJsonEntry(view, list) && named(collected, view, list);
  const removals =
    tree === ARCHIVE
      ? jsonRemovals(
          context.file,
          ends,
          removed,
          (list) =>
            readableJson(ends.baseline, list) && readableJson(ends.final, list),
        )
      : { checks: [], remaining: removed };
  take(collected, "values", removals.checks);
  for (const pointer of removals.remaining) removedCheck(collected, pointer);
  return { ...collected, runs };
};

const xmlChange = (
  change: DesktopStateDifference,
  ends: AddedContext["ends"],
  tree: CheckTree,
): DesktopStateDifference => ({
  ...change,
  added: change.added.filter((pointer) => tree.xml(ends.final, pointer)),
  changed: change.changed.filter((pointer) => tree.xml(ends.final, pointer)),
  removed: change.removed.filter((pointer) => tree.xml(ends.baseline, pointer)),
});

const attributeTexts = (
  collected: Collected,
  change: DesktopStateDifference,
) => {
  const { file, ends, tree, limit } = collected.context;
  const covered = new Map<string, readonly string[]>();
  for (const { owner, key } of textAttributes(
    change,
    ends,
    collected.context.noise,
  )) {
    const found =
      tree.root(ends.final, owner) === owner ||
      tree.root(ends.baseline, owner) === owner
        ? attributeTextCheck(
            {
              file,
              ends,
              named: (at) => named(collected, ends.final, at),
              chars: limit.chars,
            },
            owner,
            key,
          )
        : undefined;
    if (found !== undefined && !covered.has(found.element)) {
      covered.set(found.element, [key]);
      take(collected, "elements", [found.check]);
    }
  }
  return readsText(covered);
};

const namedDraftWithin = (
  file: string,
  ends: AddedContext["ends"],
  tree: CheckTree,
  options: NamedOptions,
): NamedDraft => {
  const change = diffNamedMembers(
    ends.baseline,
    ends.final,
    tree === ARCHIVE ? "zip" : "xml",
  );
  const generatedReferences: string[] = [];
  const noise = changeNoise(change, ends, (view, pointer) =>
    valueFormat(tree, view, pointer),
  );
  const named = (view: JsonValue | null, pointer: string) =>
    byName(view, pointer, tree) && !tree.leavesOut(view, pointer);
  const texts = wholeTextSuggestions(file, change, ends, {
    limit: options.limit,
    inTree: (pointer) =>
      tree.xml(ends.final, pointer) &&
      tree.root(ends.final, pointer) === pointer,
    name: (pointer) => (named(ends.final, pointer) ? pointer : undefined),
    noise: (pointer) => noise(pointer) !== undefined,
  });
  const checks = collectChecks(
    {
      file,
      ends,
      tree,
      limit: options.limit,
      texts,
      noise,
      generated: options.generated,
      generatedReferences,
    },
    change,
  );
  const noisy = (check: Suggestion) => isNoisy(noise, check);
  const counts = draftCounts(
    {
      file,
      ends,
      whole: (view, list) =>
        named(view, list) && !tree.arrayLeavesOut(view, list),
      noisy: (pointer) => noise(pointer) !== undefined,
      covered: texts.covers,
      coveredRun: checks.runs,
    },
    xmlChange(change, ends, tree),
  );
  const clean = [
    ...texts.suggestions.filter((check) => !noisy(check)),
    ...checks.elements,
    ...checks.values,
    ...counts.checks,
  ];
  const flaggable = [
    ...texts.suggestions.filter(noisy),
    ...checks.noise.elements,
    ...checks.noise.values,
  ];
  const edited = clean.length > 0 || checks.positional.real > 0;
  const suggested = (
    edited
      ? clean
      : options.document
        ? flaggable.slice(0, MAX_FLAGGED) // generation-cap: suggested checks of flagged values
        : flaggable
  ).slice(0, options.limit.suggestions);
  const listed = [...change.added, ...change.changed, ...change.removed];
  const { values, cut } = draftValues(change, {
    ends,
    listed: tree.listed,
    noise,
    format: (view, pointer) => valueFormat(tree, view, pointer),
    referenceRoots: (view) => referenceRoots(tree, view),
  });
  const guards = edited
    ? [
        ...texts.guards,
        ...draftGuards(
          {
            file,
            ends,
            named,
            noisy: (pointer) => noise(pointer) !== undefined,
            chars: options.limit.chars,
          },
          suggested.filter(
            (check) =>
              "pointer" in check && tree.xml(ends.final, check.pointer),
          ),
        ),
      ]
        // generation-cap: suggested guards
        .slice(0, MAX_GUARDS)
        .concat(counts.guards)
    : [];
  const forEntry = (check: Suggestion) => checkEntryFormat(ends.final, check);
  return {
    suggested: tree === ARCHIVE ? suggested.map(forEntry) : suggested,
    values,
    valuesCut: cut,
    guards: tree === ARCHIVE ? guards.map(forEntry) : guards,
    notes: generatedReferenceNotes(file, innermost(generatedReferences)),
    facts: factsOf(checks, texts, {
      listed,
      noise,
      flagged: edited ? [] : suggested,
    }),
  };
};

export const namedDraft = (
  file: string,
  ends: AddedContext["ends"],
  tree: CheckTree,
  options: NamedOptions,
): NamedDraft =>
  withSeedPairingCache(() => namedDraftWithin(file, ends, tree, options));

const factsOf = (
  checks: Collected,
  texts: WholeTextSuggestions,
  change: {
    readonly listed: readonly string[];
    readonly noise: (pointer: string) => NoiseReason | undefined;
    readonly flagged: readonly Suggestion[];
  },
): NamedFacts => ({
  positional: checks.positional.count,
  positionalTags: [...checks.positional.tags],
  long: [...new Set([...texts.long, ...checks.fieldLong])],
  changes: change.listed.length,
  noise: change.listed.filter((pointer) => change.noise(pointer) !== undefined)
    .length,
  flagged: change.flagged.flatMap((check) =>
    "pointer" in check ? [check.pointer] : [],
  ),
});
