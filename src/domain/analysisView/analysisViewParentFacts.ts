import { isImmutableJsonSnapshot } from "../immutableJson.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { UnsignedAnalysisView } from "./analysisViewResult.js";

/**
 * Strings the retained parent already states: its Evidence-level
 * `limitations`, the `limitations` arrays its normalized result reaches
 * through object properties (top-level, graph, semantic-graph, API and
 * collection caveats), and the caveat each record of an array states
 * directly. The walk does not descend into a record's other members, which
 * hold captured target data such as HAR bodies; a `limitations` key there is
 * not a REA caveat and must never hide one. A paged view that repeats a
 * parent fact references it through `parent_evidence_id`.
 */
export const parentFactStrings = (
  parent: AnalysisViewParent,
): ReadonlySet<string> => {
  const nested = resultFactStrings(parent);
  if (parent.limitations.length === 0) return nested;
  const facts = new Set<string>(nested);
  for (const limitation of parent.limitations) facts.add(limitation);
  return facts;
};

/** Walk each sealed retained result once, not once per requested page. */
const sealedResultFacts = new WeakMap<object, ReadonlySet<string>>();

const resultFactStrings = (parent: AnalysisViewParent): ReadonlySet<string> => {
  const source = parent.normalizedResult;
  const reusable =
    parent.sealedResult === true &&
    typeof source === "object" &&
    source !== null &&
    isImmutableJsonSnapshot(source);
  const known = reusable ? sealedResultFacts.get(source) : undefined;
  if (known !== undefined) return known;
  const facts = new Set<string>();
  collectLimitations(source, facts);
  if (reusable) sealedResultFacts.set(source, facts);
  return facts;
};

/** Collect caveats through object properties and each record's own caveat. */
const collectLimitations = (value: unknown, facts: Set<string>): void => {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (typeof current !== "object" || current === null) continue;
    if (Array.isArray(current)) {
      for (const record of current) addRecordLimitations(record, facts);
      continue;
    }
    for (const [key, item] of Object.entries(current)) {
      if (key === "limitations" && Array.isArray(item))
        addLimitations(item, facts);
      else pending.push(item);
    }
  }
};

/** A record's own caveat, without reading the data the record carries. */
const addRecordLimitations = (record: unknown, facts: Set<string>): void => {
  if (typeof record !== "object" || record === null || Array.isArray(record))
    return;
  const limitations = (record as { readonly limitations?: unknown })
    .limitations;
  if (Array.isArray(limitations)) addLimitations(limitations, facts);
};

/** Add every string in one `limitations` array to the parent-fact set. */
const addLimitations = (
  value: readonly unknown[],
  facts: Set<string>,
): void => {
  for (const limitation of value)
    if (typeof limitation === "string") facts.add(limitation);
};

/**
 * Drop parent-stated facts from one projected page. View-specific entries
 * survive: paging and truncation notices, availability reasons, and coverage
 * counts are the page's own facts, not the parent's. The caller keeps
 * summary views whole (the `summary` view and summary collections), so
 * parent limitations, unknowns, and coverage are still stated once on the
 * summary (and always on the retained parent).
 */
export const omitParentFactsFromPage = <View extends UnsignedAnalysisView>(
  parent: AnalysisViewParent,
  view: View,
): View => {
  const facts = parentFactStrings(parent);
  if (facts.size === 0) return view;
  const limitations = view.limitations.filter(
    (limitation) => !facts.has(limitation),
  );
  // Environment views carry structured unknowns ({kind, statement}), which
  // never restate a parent limitation string; only plain string unknowns
  // are stripped.
  const unknowns = isStringArray(view.unknowns)
    ? view.unknowns.filter((unknown) => !facts.has(unknown))
    : view.unknowns;
  if (
    limitations.length === view.limitations.length &&
    unknowns === view.unknowns
  )
    return view;
  // Stripping only removes array elements, so the shape is unchanged; the
  // cast bridges the union spread, which TypeScript cannot correlate.
  return { ...view, limitations, unknowns } as View;
};

/** Whether every unknown in a view is a plain string (not a structured one). */
const isStringArray = (value: readonly unknown[]): value is string[] =>
  value.every((item) => typeof item === "string");
