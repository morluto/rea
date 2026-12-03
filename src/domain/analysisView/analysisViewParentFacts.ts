import { isImmutableJsonSnapshot } from "../immutableJson.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { UnsignedAnalysisView } from "./analysisViewResult.js";

/**
 * Strings the retained parent already states: its Evidence-level
 * `limitations` plus every string under a `limitations` key anywhere in its
 * normalized result (top-level, graph, semantic-graph, flow, and API
 * limitations all live there). A paged view that repeats one of these strings
 * restates a parent fact; the string stays exactly reachable on the parent
 * through the view's `parent_evidence_id`.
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

/** Collect strings from `limitations` arrays without recursing into them. */
const collectLimitations = (value: unknown, facts: Set<string>): void => {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) {
      for (const item of current) pending.push(item);
      continue;
    }
    if (typeof current !== "object" || current === null) continue;
    for (const [key, item] of Object.entries(current)) {
      if (key === "limitations" && Array.isArray(item))
        addLimitations(item, facts);
      else pending.push(item);
    }
  }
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
