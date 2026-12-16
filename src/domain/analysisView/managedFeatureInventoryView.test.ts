import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import type { ManagedFeatureInventory } from "../managed/managedFeatureInventory.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";

const SHA = "a".repeat(64);
const site = { method: "App.Main", method_token: "0x06000001", il_offset: 0 };

const parentFor = (report: ManagedFeatureInventory): AnalysisViewParent => {
  const evidence = createEvidence(
    {
      path: report.artifact.path,
      sha256: SHA,
      format: "pe",
      architecture: "x86",
    },
    { id: "feature-view-test", name: "Feature view test", version: "1" },
    {
      operation: "inventory_managed_features",
      parameters: { path: report.artifact.path },
      result: report,
      confidence: "observed",
    },
  );
  return {
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    predicateType: evidence.predicate_type,
    subject: evidence.subject,
    normalizedResult: structuredClone(report),
    limitations: evidence.limitations,
    provider: evidence.provider,
  };
};

const enumNamed = (
  type: string,
  kind_name: boolean,
  argument_sites: number,
) => ({
  type,
  token: "0x02000001",
  underlying_type: "i4",
  kind_name,
  members: [{ name: "A", value: "0" }],
  argument_sites,
});

it("summarizes kind-named enums first and groups enum arguments by enum", () => {
  const argument = (type: string, value: string) => ({
    enum: type,
    defined_here: false,
    value,
    member: null,
    callee: "Loc.Get",
    parameter: 0,
    ...site,
  });
  const report: ManagedFeatureInventory = {
    artifact: { path: "/artifacts/App.exe", sha256: SHA, bytes: 4096 },
    enums: [
      enumNamed("App.Colors", false, 9),
      enumNamed("App.MenuType", true, 1),
    ],
    enum_arguments: [
      argument("Loc.LocKey", "1"),
      argument("Loc.LocKey", "2"),
      argument("Loc.LocKey", "2"),
      argument("App.MenuType", "0"),
    ],
    guid_literals: [{ value: "44eca225-98f6-489c-b97a-03163e83ce7e", ...site }],
    coverage: { status: "complete", methods: 1, undecoded_methods: 0 },
    limitations: [],
  };
  const result = projectAnalysisView(parentFor(report), { kind: "summary" });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    summary: {
      enums: [
        { type: "App.MenuType", kind_name: true, member_count: 1 },
        { type: "App.Colors", kind_name: false, argument_sites: 9 },
      ],
      enum_count: 2,
      enum_argument_groups: [
        { enum: "Loc.LocKey", sites: 3, distinct_values: 2 },
        { enum: "App.MenuType", sites: 1, distinct_values: 1 },
      ],
      enum_argument_count: 4,
      guid_literal_count: 1,
    },
  });
});
