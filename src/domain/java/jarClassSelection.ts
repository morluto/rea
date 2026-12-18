import { z } from "zod";
import type { ArtifactInventorySnapshot } from "../artifactInventorySnapshot.js";
import { artifactRootOccurrence } from "../artifactGraph.js";
import { err, ok, type Result } from "../result.js";

const versionsPrefix = "META-INF/versions/";
const maximumJavaRelease = 2 ** 31 - 1;

export const jarClassSelectionSchema = z.strictObject({
  internal_name: z
    .string()
    .min(1)
    .describe("Case-sensitive JVM internal class name, such as app/Main"),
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

export const selectJarClassOccurrence = (
  snapshot: ArtifactInventorySnapshot,
  selection: JarClassSelection,
): Result<string, string> => {
  if (snapshot.manifest.root_format !== "jar")
    return err("JVM class selection requires a JAR artifact");
  if (snapshot.coverage.status !== "complete")
    return err("The JAR directory has incomplete coverage");
  const { internal_name: name, java_release: javaRelease } = selection;
  if (
    name
      .split("/")
      .some(
        (part) =>
          part.length === 0 || /[.;[\\]/u.test(part) || part.includes("\0"),
      )
  )
    return err(
      "Supply an internal class name such as app/Main, without the .class suffix",
    );
  const manifest = artifactRootOccurrence(snapshot)?.format_metadata;
  const declaration =
    manifest?.kind === "jar-manifest" ? manifest.multi_release : null;
  if (javaRelease >= 9 && declaration === null)
    return err("The JAR multi-release manifest decision is unresolved");

  const entryName = `${name}.class`;
  let selectedId: string | undefined;
  let selectedRelease = 0;
  let ambiguous = false;
  for (const row of snapshot.occurrences) {
    if (row.entry_kind !== "file") continue;
    const path = row.source_path ?? row.logical_path;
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
    selectedId = row.occurrence_id;
    selectedRelease = release;
    ambiguous = false;
  }
  if (ambiguous)
    return err("The effective JAR class path has duplicate occurrences");
  return selectedId === undefined
    ? err(
        "The requested class has no effective JAR entry for the selected Java release",
      )
    : ok(selectedId);
};
