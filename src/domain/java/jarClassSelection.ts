import { z } from "zod";
import type { ArtifactInventorySnapshot } from "../artifactInventorySnapshot.js";
import {
  artifactRootOccurrence,
  type ArtifactOccurrence,
} from "../artifactGraph.js";
import { rejectUnpairedSurrogates } from "../stringPatterns.js";
import { err, ok, type Result } from "../result.js";

const versionsPrefix = "META-INF/versions/";
const maximumJavaRelease = 2 ** 31 - 1;

const internalName = rejectUnpairedSurrogates(
  z
    .string()
    .min(1, "Supply an internal name such as app/Main")
    .refine(
      (name) =>
        !name.startsWith("/") &&
        !name.endsWith("/") &&
        !name.includes("//") &&
        !/[.;[\\]/u.test(name) &&
        !name.includes("\0"),
      "Use nonempty slash-separated names such as app/Main, without dots, semicolons, [, backslashes, NUL or the .class suffix",
    ),
  "Use a well-formed Unicode internal name such as app/Main",
);

export const jarClassSelectionSchema = z.strictObject({
  internal_name: internalName.describe(
    "Case-sensitive JVM internal class name, such as app/Main",
  ),
  java_release: z.int().min(8).max(maximumJavaRelease),
});
export type JarClassSelection = z.infer<typeof jarClassSelectionSchema>;

const parseVersionedJarEntry = (
  path: string,
): { readonly release: number; readonly entry: string } | undefined => {
  if (!path.startsWith(versionsPrefix)) return undefined;
  const rest = path.slice(versionsPrefix.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  const version = rest.slice(0, slash);
  if (!/^[1-9][0-9]{0,9}$/u.test(version)) return undefined;
  const release = Number(version);
  if (release < 9 || release > maximumJavaRelease) return undefined;
  const entry = rest.slice(slash + 1);
  return entry === "" || entry.startsWith("META-INF/")
    ? undefined
    : { release, entry };
};

export const jarLookup = (inventory: {
  readonly occurrences: readonly ArtifactOccurrence[];
}) => {
  const metadata = artifactRootOccurrence(inventory)?.format_metadata;
  const root = metadata?.kind === "jar-manifest" ? metadata : undefined;
  return {
    multiRelease: root?.multi_release ?? null,
    storedName: (row: ArtifactOccurrence): string | null | undefined => {
      if (row.parent_occurrence_id === null) return undefined;
      if (row.format_metadata?.kind === "jar-entry")
        return row.format_metadata.stored_name;
      return root?.stored_name_overrides === "recorded"
        ? (row.source_path ?? row.logical_path)
        : undefined;
    },
  };
};

export const selectJarClassOccurrence = (
  snapshot: ArtifactInventorySnapshot,
  selection: JarClassSelection,
): Result<string, string> => {
  if (snapshot.manifest.root_format !== "jar")
    return err("JVM class selection requires a JAR artifact");
  if (snapshot.coverage.status !== "complete")
    return err("The JAR directory has incomplete coverage");
  const { internal_name: name, java_release: javaRelease } = selection;
  const { multiRelease: declaration, storedName } = jarLookup(snapshot);
  if (javaRelease >= 9 && declaration === null)
    return err("The JAR multi-release manifest decision is unresolved");

  const entryName = `${name}.class`;
  let selected: ArtifactOccurrence | undefined;
  let selectedRelease = 0;
  let ambiguous = false;
  for (const row of snapshot.occurrences) {
    if (row.parent_occurrence_id === null) continue;
    const path = storedName(row);
    if (path === undefined)
      return err("The JAR inventory lacks stored entry names");
    if (path === null) return err("A stored JAR entry name is not valid UTF-8");
    const versioned =
      declaration === true ? parseVersionedJarEntry(path) : undefined;
    const release =
      path === entryName
        ? 8
        : versioned?.entry === entryName && versioned.release <= javaRelease
          ? versioned.release
          : undefined;
    if (release === undefined || release < selectedRelease) continue;
    if (release === selectedRelease) {
      ambiguous = true;
      continue;
    }
    selected = row;
    selectedRelease = release;
    ambiguous = false;
  }
  if (ambiguous)
    return err("The effective JAR class path has duplicate occurrences");
  if (selected === undefined)
    return err(
      "The requested class has no effective JAR entry for the selected Java release",
    );
  if (selected.entry_kind !== "file")
    return err("The effective JAR class entry is not a regular file");
  return ok(selected.occurrence_id);
};
