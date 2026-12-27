import { z } from "zod";
import type { ArtifactInventorySnapshot } from "../artifactInventorySnapshot.js";
import {
  artifactRootOccurrence,
  type ArtifactOccurrence,
} from "../artifactGraph.js";
import { distinctItems } from "../schemaConstraints.js";
import { rejectUnpairedSurrogates } from "../stringPatterns.js";
import { err, ok, type Result } from "../result.js";

const versionsPrefix = "META-INF/versions/";
const maximumJavaRelease = 2 ** 31 - 1;

const internalName = rejectUnpairedSurrogates(
  z
    .string()
    .min(1, "Supply an internal name such as app/Main")
    .regex(
      /^(?:[^.;\x5b\x2f\x5c\x00]+(?:\x2f[^.;\x5b\x2f\x5c\x00]+)*)?$/u,
      "Use nonempty slash-separated names such as app/Main, without dots, semicolons, [, backslashes, NUL or the .class suffix",
    ),
  "Use a well-formed Unicode internal name such as app/Main",
);

const javaRelease = z.int().min(8).max(maximumJavaRelease);

export const jarSingleClassSelectionSchema = z.strictObject({
  internal_name: internalName,
  java_release: javaRelease,
});

export const jarClassSelectionSchema = z.strictObject({
  internal_name: z
    .union([
      internalName,
      distinctItems(
        z.array(internalName).min(1),
        "JVM internal names must be unique",
      ),
    ])
    .describe(
      "A case-sensitive JVM internal name such as app/Main, or a nonempty array of distinct names",
    ),
  java_release: javaRelease,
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

export interface JarDirectoryMember {
  readonly id: string;
  readonly storedName: string | null | undefined;
  readonly regularFile: boolean;
}

interface JarClassCandidate<Member> {
  readonly member: Member;
  readonly storedName: string;
  readonly release: number;
  ambiguous: boolean;
}

export const selectJarClassOccurrences = (
  snapshot: ArtifactInventorySnapshot,
  selection: JarClassSelection,
): Result<readonly string[], string> => {
  if (snapshot.manifest.root_format !== "jar")
    return err("JVM class selection requires a JAR artifact");
  if (snapshot.coverage.status !== "complete")
    return err("The JAR directory has incomplete coverage");
  const { multiRelease: declaration, storedName } = jarLookup(snapshot);
  function* members(): Generator<JarDirectoryMember> {
    for (const row of snapshot.occurrences) {
      if (row.parent_occurrence_id === null) continue;
      yield {
        id: row.occurrence_id,
        storedName: storedName(row),
        regularFile: row.entry_kind === "file",
      };
    }
  }
  const result = selectJarClassMembers(members(), declaration, selection);
  return result.ok ? ok(result.value.map(({ member }) => member.id)) : result;
};

export const selectJarClassMembers = <Member extends JarDirectoryMember>(
  members: Iterable<Member>,
  declaration: boolean | null,
  selection: JarClassSelection,
): Result<readonly JarClassCandidate<Member>[], string> => {
  const { internal_name: names, java_release: javaRelease } = selection;
  const effectiveMultiRelease = javaRelease >= 9 ? declaration : false;
  const manifestUnresolved = effectiveMultiRelease === null;

  const entries = new Map<string, JarClassCandidate<Member> | undefined>();
  for (const name of typeof names === "string" ? [names] : names)
    entries.set(`${name}.class`, undefined);

  const consider = (
    entry: string,
    release: number,
    member: Member,
    storedName: string,
  ): void => {
    if (!entries.has(entry)) return;
    const best = entries.get(entry);
    if (best === undefined || release > best.release)
      entries.set(entry, { member, storedName, release, ambiguous: false });
    else if (release === best.release) best.ambiguous = true;
  };

  for (const member of members) {
    const path = member.storedName;
    if (path === undefined)
      return err("The JAR inventory lacks stored entry names");
    if (path === null) return err("A stored JAR entry name is not valid UTF-8");
    consider(path, 8, member, path);
    if (effectiveMultiRelease !== false) {
      const versioned = parseVersionedJarEntry(path);
      if (versioned !== undefined && versioned.release <= javaRelease)
        consider(versioned.entry, versioned.release, member, path);
    }
  }

  const selected = new Map<string, JarClassCandidate<Member>>();
  for (const [entry, best] of entries) {
    if (best === undefined)
      return err(
        `The requested class has no effective JAR entry for the selected Java release (${entry})`,
      );
    if (manifestUnresolved) continue;
    if (best.ambiguous)
      return err(
        `The effective JAR class path has duplicate occurrences (${entry})`,
      );
    if (!best.member.regularFile)
      return err(
        `The effective JAR class entry is not a regular file (${entry})`,
      );
    if (selected.has(best.member.id))
      return err(
        `More than one requested name selects the same JAR entry (${entry})`,
      );
    selected.set(best.member.id, best);
  }
  return manifestUnresolved
    ? err("The JAR multi-release manifest decision is unresolved")
    : ok([...selected.values()]);
};
