import { z } from "zod";
import { digestSchema } from "../digests.js";
import type { JavaScriptSourceSelection } from "./javascriptSourceSelection.js";
import type { JavaScriptStaticAnalysis } from "./javascriptStaticAnalysisTypes.js";
import type {
  ArtifactInventoryCoverage,
  ArtifactOccurrence,
} from "../artifactGraph.js";
import type { ArtifactInventorySnapshot } from "../artifactInventorySnapshot.js";
import type { JsonValue } from "../jsonValue.js";

export const javaScriptFileOccurrenceSchema = z.strictObject({
  container_sha256: digestSchema,
  path: z.string().min(1),
  sha256: digestSchema,
});
export type JavaScriptFileOccurrence = z.infer<
  typeof javaScriptFileOccurrenceSchema
>;

export const isJavaScriptGrammarPath = (path: string): boolean =>
  /\.(?:cjs|mjs|js|jsbundle|jsx)$/iu.test(path);

export const isJavaScriptSourcePath = (path: string): boolean =>
  isJavaScriptGrammarPath(path) || /\.(?:cts|mts|ts|tsx)$/iu.test(path);

export type JavaScriptArtifactFileKind =
  | "package-json"
  | "json"
  | "javascript"
  | "html"
  | "source-map"
  | "native-addon"
  | "hermes-bytecode";

export const hermesBytecodeLimitation = (path: string): string =>
  `${path} is Hermes bytecode, not JavaScript source. REA does not decompile or disassemble Hermes bytecode, so the application logic it holds was not analyzed and remains unknown, not absent.`;

export interface JavaScriptArtifactFile {
  readonly path: string;
  readonly container_sha256: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly inventory_artifact_id: string;
  readonly kind: JavaScriptArtifactFileKind;
  readonly unpacked: boolean;
  readonly text:
    | { readonly included: true; readonly value: string }
    | {
        readonly included: false;
        readonly reason:
          | "not-applicable"
          | "invalid-utf8"
          | "outside-analysis-scope";
      };
}

export const javaScriptArtifactTextExclusion = (
  file: JavaScriptArtifactFile,
): string | null => {
  if (file.text.included || file.text.reason === "not-applicable") return null;
  if (file.text.reason === "invalid-utf8" && file.kind !== "javascript")
    return null;
  return file.text.reason === "outside-analysis-scope"
    ? "Source was not analyzed because it is outside the caller-selected source_paths."
    : "Source bytes are not valid UTF-8; JavaScript semantics were not analyzed.";
};

export const javaScriptSemanticSourceExclusion = (
  file: JavaScriptArtifactFile,
  parseStatus: JavaScriptStaticAnalysis["parse_status"] | null,
): string | null => {
  if (file.kind !== "javascript") return null;
  return (
    javaScriptArtifactTextExclusion(file) ??
    (parseStatus === "failed"
      ? "JavaScript syntax could not be parsed; JavaScript semantics were not analyzed."
      : null)
  );
};

export interface JavaScriptUnanalyzedArtifactFile {
  readonly path: string;
  readonly container_sha256: string;
  readonly sha256: string | null;
  readonly bytes: number | null;
  readonly inventory_artifact_id: string | null;
  readonly inventory_occurrence_id?: string;
  readonly kind?: JavaScriptArtifactFileKind;
  readonly artifact_kind?: ArtifactOccurrence["artifact_kind"];
  readonly hash_status?:
    | "verified"
    | "mismatched"
    | "not-hashed"
    | "unavailable";
  readonly limitations?: readonly string[];
}

export interface JavaScriptUnanalyzedArtifactLookup {
  readonly coverage: ArtifactInventoryCoverage;
  get(path: string): JavaScriptUnanalyzedArtifactFile | undefined;
  hasDirectory(path: string, containerSha256: string | undefined): boolean;
  filePathsBelow?(path: string): Iterable<string> | undefined;
}

export interface JavaScriptArtifactContainer {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly inventory_artifact_id: string;
}

export interface JavaScriptArtifactFileSet {
  readonly files: readonly JavaScriptArtifactFile[];
  readonly unanalyzed_files?: JavaScriptUnanalyzedArtifactLookup;
  readonly unavailable_relevant_files: readonly JavaScriptUnanalyzedArtifactFile[];
  readonly containers: readonly JavaScriptArtifactContainer[];
  readonly text_bytes_read: number;
  readonly invalid_utf8_files: number;
  readonly source_selection?: JavaScriptSourceSelection;
  readonly module_type_manifests?: readonly JavaScriptArtifactFile[];
}

const APPLICATION_INPUT_KINDS: ReadonlySet<JavaScriptArtifactFileKind> =
  new Set([
    "javascript",
    "html",
    "package-json",
    "source-map",
    "hermes-bytecode",
  ]);

export type JavaScriptApplicationInputPresence =
  | "present"
  | "empty"
  | "absent"
  | "unknown";

const isContainedEntry = ({
  parent_occurrence_id: parent,
  entry_kind: kind,
}: ArtifactOccurrence): boolean => parent !== null && kind !== "directory";

export const javaScriptApplicationInputPresence = (
  files: JavaScriptArtifactFileSet,
  snapshot: Pick<ArtifactInventorySnapshot, "coverage" | "occurrences">,
): JavaScriptApplicationInputPresence => {
  if (
    files.containers.length > 0 ||
    files.files.some(({ kind }) => APPLICATION_INPUT_KINDS.has(kind)) ||
    files.unavailable_relevant_files.some(
      ({ kind }) => kind !== undefined && APPLICATION_INPUT_KINDS.has(kind),
    )
  )
    return "present";
  if (
    snapshot.coverage.status !== "complete" ||
    files.unavailable_relevant_files.some(({ kind }) => kind === undefined)
  )
    return "unknown";
  return snapshot.occurrences.some(isContainedEntry) ? "absent" : "empty";
};

export const javaScriptAbsentInputDiagnostics = (
  files: JavaScriptArtifactFileSet,
  snapshot: Pick<ArtifactInventorySnapshot, "occurrences">,
): Readonly<Record<string, JsonValue>> => {
  const byFormat = new Map<string, number>();
  let entries = 0;
  for (const occurrence of snapshot.occurrences) {
    if (!isContainedEntry(occurrence)) continue;
    entries += 1;
    const format = occurrence.artifact_format;
    byFormat.set(format, (byFormat.get(format) ?? 0) + 1);
  }
  return {
    inventoried_entries: entries,
    entries_by_format: Object.fromEntries(
      [...byFormat].sort(([left], [right]) => (left < right ? -1 : 1)),
    ),
    json_files: files.files.filter(({ kind }) => kind === "json").length,
    native_addon_files: files.files.filter(
      ({ kind }) => kind === "native-addon",
    ).length,
  };
};

export const JAVASCRIPT_ABSENT_INPUT_OPERATIONS = [
  "inspect_desktop_application",
  "audit_release_exposure",
  "inspect_artifact",
  "open_binary",
] as const;
