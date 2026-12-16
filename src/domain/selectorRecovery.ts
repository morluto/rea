import {
  currentAnalysisRefusalSpelling,
  type AnalysisRefusalSpelling,
} from "./analysisRefusalSpelling.js";

/** Literal context stays separate from operation IDs and parameter names. */
export type SelectorRecoveryPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "parameter"; readonly name: string }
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
      part.kind === "text" || part.kind === "parameter"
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
    recovery.flatMap((part) => (part.kind === "operations" ? part.names : [])),
  ),
];

/** Rebind a named request parameter inside delegated recovery hints. */
export const remapSelectorRecoveryParameter = (
  recovery: SelectorRecovery,
  fromName: string,
  toName: string,
): SelectorRecovery =>
  freezeSelectorRecovery(
    recovery.map((part) =>
      part.kind === "parameter" && part.name === fromName
        ? { kind: "parameter", name: toName }
        : part,
    ),
  );

/** Exclude marked data text without rewriting canonical operation or parameter identity. */
export const redactSelectorRecovery = (
  recovery: SelectorRecovery,
  text: (value: string) => string,
): SelectorRecovery =>
  freezeSelectorRecovery(
    recovery.map((part) =>
      part.kind === "text"
        ? { ...part, text: text(part.text) }
        : part.kind === "parameter"
          ? { ...part }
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
      if (part.kind === "parameter") return part.name;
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
