import {
  nuitkaStandaloneFactsSchema,
  type NuitkaMetadata,
  type NuitkaStandaloneFacts,
} from "../../domain/nuitka/nuitkaFacts.js";

export interface NuitkaStandaloneMemberEvidence {
  readonly occurrence_id: string;
  readonly nuitka: NuitkaMetadata | null;
  readonly declared_entry_module: string | null;
  readonly declared_module_name: string | null;
  readonly imported_names: readonly string[];
  readonly resolved_name: string;
  readonly declared_data_source: string | null;
}

export interface NuitkaStandaloneClassification {
  readonly facts: NuitkaStandaloneFacts;
  readonly compile_mode: "standalone" | "unknown";
}

export const classifyNuitkaStandaloneDirectory = (
  members: readonly NuitkaStandaloneMemberEvidence[],
): NuitkaStandaloneClassification => {
  const limitations: string[] = [];
  const evidence = new Set<string>();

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
