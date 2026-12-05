/** Standalone directory classification.
 *
 * Pure aggregation over per-member evidence: the Nuitka carrier facts come
 * from the standalone annotation (`nuitka`), while entry, import-table
 * and declared-data evidence must be supplied by the caller from verifiable
 * member metadata. Roles are assigned only from that evidence — never from
 * file extensions or names — members without verifiable evidence stay out of
 * every role list and are noted in `limitations`. The directory-level
 * `compile_mode` is `standalone` only when an entry and at least one
 * resolvable runtime dependency are both confirmed, `unknown` otherwise
 * (including residual directories and entry-less directories); it is held by
 * the inventory's top-level field, not by `NuitkaStandaloneFacts`.
 */

import {
  nuitkaStandaloneFactsSchema,
  type NuitkaMetadata,
  type NuitkaStandaloneFacts,
} from "../../domain/nuitka/nuitkaFacts.js";

/** Per-member evidence consumed by the classifier. `nuitka` is the standalone
 * annotation result (`null` when the member has no confirmed carrier);
 * entry/import/data fields are `null`/empty without verifiable evidence. */
export interface NuitkaStandaloneMemberEvidence {
  readonly occurrence_id: string;
  readonly nuitka: NuitkaMetadata | null;
  /** Entry-module declaration from verifiable module metadata;
   * the declared entry module name, or `null`. */
  readonly declared_entry_module: string | null;
  /** Module name declared by verifiable module metadata, or `null`. */
  readonly declared_module_name: string | null;
  /** Native import names from the member's verified import table; never
   * inferred from file names. */
  readonly imported_names: readonly string[];
  /** The member's resolvable name inside the directory (its base file
   * name); the join key for import-table resolution. */
  readonly resolved_name: string;
  /** Declared data-file evidence source, or `null` to keep the role
   * unknown. */
  readonly declared_data_source: string | null;
}

export interface NuitkaStandaloneClassification {
  readonly facts: NuitkaStandaloneFacts;
  /** Directory-level compile mode: `standalone` requires a confirmed entry
   * plus at least one resolvable runtime dependency, else `unknown`. */
  readonly compile_mode: "standalone" | "unknown";
}

export const classifyNuitkaStandaloneDirectory = (
  members: readonly NuitkaStandaloneMemberEvidence[],
): NuitkaStandaloneClassification => {
  const limitations: string[] = [];
  const evidence = new Set<string>();

  // Entry: only a member with verifiable entry-module metadata.
  // Conflicting declarations leave the entry unresolved rather than picking
  // one arbitrarily.
  const entryCandidates = members.filter(
    (member) => member.declared_entry_module !== null,
  );
  const entry =
    entryCandidates.length === 1 ? (entryCandidates[0] ?? null) : null;
  if (entry !== null) evidence.add("module-metadata:entry");
  if (entryCandidates.length > 1)
    limitations.push(
      `${entryCandidates.length} members declare entry-module evidence (${entryCandidates
        .map((member) => member.occurrence_id)
        .join(", ")}); the directory entry stays unresolved.`,
    );

  // Runtime dependencies: a member whose resolved name matches an
  // import name declared by the entry or a confirmed module. Duplicate
  // resolved names would make the join ambiguous, so they resolve to
  // nothing and stay unknown.
  const byResolvedName = new Map<string, string>();
  const ambiguousNames = new Set<string>();
  for (const member of members) {
    if (byResolvedName.has(member.resolved_name))
      ambiguousNames.add(member.resolved_name);
    else byResolvedName.set(member.resolved_name, member.occurrence_id);
  }
  const runtime = new Set<string>();
  const importers = members.filter(
    (member) => member.declared_entry_module !== null || member.nuitka !== null,
  );
  for (const importer of importers) {
    for (const importedName of importer.imported_names) {
      if (ambiguousNames.has(importedName)) continue;
      const target = byResolvedName.get(importedName);
      if (target === undefined || target === importer.occurrence_id) continue;
      runtime.add(target);
      evidence.add("import-table");
    }
  }

  const modules: string[] = [];
  const data: string[] = [];
  let unknownRoles = 0;
  for (const member of members) {
    if (member === entry || runtime.has(member.occurrence_id)) continue;
    if (member.nuitka !== null) {
      modules.push(member.occurrence_id);
      // A compiled module is evidenced by its constants blob, an onefile
      // member by its carrier layout.
      evidence.add(
        member.nuitka.evidence_source === "module-metadata"
          ? "module-metadata"
          : "carrier-layout",
      );
    } else if (member.declared_data_source !== null) {
      data.push(member.occurrence_id);
      evidence.add("declared-data");
    } else {
      unknownRoles += 1;
    }
  }
  if (unknownRoles > 0)
    limitations.push(
      `${unknownRoles} directory member${unknownRoles === 1 ? " has" : "s have"} no verifiable role evidence; their role${unknownRoles === 1 ? " stays" : "s stay"} unknown.`,
    );

  const facts = nuitkaStandaloneFactsSchema.parse({
    entry_occurrence_id: entry === null ? null : entry.occurrence_id,
    module_occurrence_ids: modules,
    runtime_occurrence_ids: [...runtime],
    data_occurrence_ids: data,
    evidence_source: [...evidence],
    limitations,
  });
  return {
    facts,
    compile_mode: entry !== null && runtime.size > 0 ? "standalone" : "unknown",
  };
};
