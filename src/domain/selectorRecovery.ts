import {
  currentAnalysisRefusalSpelling,
  type AnalysisRefusalSpelling,
} from "./analysisRefusalSpelling.js";

/** Literal context stays separate from operation IDs that an adapter names. */
export type SelectorRecoveryPart =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "operations";
      readonly names: readonly string[];
      readonly prefix: string;
      readonly suffix: string;
      readonly conjunction?: "and" | "or";
    };

export type SelectorRecovery = readonly SelectorRecoveryPart[];

/** Errors retain their own immutable copy of producer-authored recovery. */
export const freezeSelectorRecovery = (
  recovery: SelectorRecovery,
): SelectorRecovery =>
  Object.freeze(
    recovery.map((part) =>
      part.kind === "text"
        ? Object.freeze({ ...part })
        : Object.freeze({
            ...part,
            names: Object.freeze([...part.names]),
          }),
    ),
  );

/** Canonical operation facts remain available separately from rendered prose. */
export const selectorRecoveryOperations = (
  recovery: SelectorRecovery,
): readonly string[] => [
  ...new Set(
    recovery.flatMap((part) => (part.kind === "text" ? [] : part.names)),
  ),
];

/** Exclude marked data text without rewriting canonical operation identity. */
export const redactSelectorRecovery = (
  recovery: SelectorRecovery,
  text: (value: string) => string,
): SelectorRecovery =>
  freezeSelectorRecovery(
    recovery.map((part) =>
      part.kind === "text"
        ? { ...part, text: text(part.text) }
        : { ...part, prefix: text(part.prefix), suffix: text(part.suffix) },
    ),
  );

/** Omit an entire operation phrase when the adapter has no callable mapping. */
export const renderSelectorRecovery = (
  recovery: SelectorRecovery,
  spelling: AnalysisRefusalSpelling = currentAnalysisRefusalSpelling(),
): string => {
  const label = spelling.operationLabel ?? ((name: string) => name);
  return recovery
    .map((part) => {
      if (part.kind === "text") return part.text;
      const names = [
        ...new Set(
          part.names.flatMap((name) => {
            const rendered = label(name);
            return rendered === undefined ? [] : [rendered];
          }),
        ),
      ];
      if (names.length === 0) return "";
      const listed =
        names.length === 1
          ? names[0]!
          : names.slice(0, -1).join(", ") +
            " " +
            (part.conjunction ?? "or") +
            " " +
            names.at(-1)!;
      return part.prefix + listed + part.suffix;
    })
    .join("")
    .trim();
};
