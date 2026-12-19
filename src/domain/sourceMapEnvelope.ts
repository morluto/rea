import { isRecord } from "../kernel/isRecord.js";

type SourceMapRecord = Readonly<Record<string, unknown>>;

export interface ExternalSourceMapSection {
  readonly section_path: readonly number[];
  readonly url: string;
}

export interface InvalidSourceMapSection {
  readonly section_path: readonly number[];
  readonly reason: string;
}

const invalidShape = (reason: string) => ({ kind: "invalid", reason }) as const;
type InvalidShape = ReturnType<typeof invalidShape>;

export type SourceMapSection =
  | { readonly kind: "embedded"; readonly map: SourceMapRecord }
  | { readonly kind: "external"; readonly url: string }
  | InvalidShape;

export type SourceMapSectionList =
  | { readonly kind: "regular" }
  | { readonly kind: "indexed"; readonly sections: readonly unknown[] }
  | InvalidShape;

/**
 * Return the JSON parsing view of retained source-map text. ECMA-426 permits
 * HTTP responses to start with `)]}'`; the first line is transport framing.
 * Keep the original text for artifact identity and Evidence provenance.
 * https://tc39.es/ecma426/#sec-fetchsourcemap
 */
export const sourceMapJsonText = (text: string): string => {
  const withoutBom = text.replace(/^\uFEFF/u, "");
  if (!withoutBom.startsWith(")]}'")) return withoutBom;
  const newline = withoutBom.search(/[\r\n]/u);
  return newline === -1 ? "" : withoutBom.slice(newline);
};

export const sourceMapFramingTruncation = (
  text: string,
):
  | { readonly availableBytes: number; readonly requiredBytes: number }
  | undefined => {
  const withoutBom = text.replace(/^\uFEFF/u, "");
  if (!withoutBom.startsWith(")]}'") || /[\r\n]/u.test(withoutBom))
    return undefined;
  const availableBytes = Buffer.byteLength(text, "utf8");
  return { availableBytes, requiredBytes: availableBytes + 1 };
};

export const classifySourceMapSection = (
  section: unknown,
): SourceMapSection => {
  if (!isRecord(section))
    return invalidShape("Indexed source-map section must be an object.");
  if (Object.hasOwn(section, "url"))
    return typeof section.url === "string"
      ? { kind: "external", url: section.url }
      : invalidShape("External source-map section URL must be a string.");
  if (!isRecord(section.map))
    return invalidShape(
      "Indexed source-map section requires an embedded map or external URL.",
    );
  if (!isVersion3Map(section.map))
    return invalidShape(
      "Indexed source-map section map is not a version 3 map.",
    );
  return { kind: "embedded", map: section.map };
};

export const classifySourceMapSections = (
  map: unknown,
): SourceMapSectionList => {
  if (!isRecord(map)) return invalidShape("Source map must be an object.");
  if (!Object.hasOwn(map, "sections")) return { kind: "regular" };
  return Array.isArray(map.sections)
    ? { kind: "indexed", sections: map.sections }
    : invalidShape("Indexed source-map sections must be an array.");
};

export const isVersion3Map = (value: unknown): value is SourceMapRecord =>
  isRecord(value) && value.version === 3;
