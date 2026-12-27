import {
  currentAnalysisRefusalSpelling,
  type AnalysisRefusalSpelling,
} from "./analysisRefusalSpelling.js";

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

export const selectorRecoveryOperations = (
  recovery: SelectorRecovery,
): readonly string[] => [
  ...new Set(
    recovery.flatMap((part) => (part.kind === "operations" ? part.names : [])),
  ),
];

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
