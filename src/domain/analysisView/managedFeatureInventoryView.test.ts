import { expect, it } from "vitest";
import { createEvidence } from "../evidence.js";
import type { ManagedFeatureInventory } from "../managed/managedFeatureInventory.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import { readManagedFeatureSummary } from "./managedFeatureSummarySource.js";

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

const argument = (type: string, value: string) => ({
  enum: type,
  defined_here: false,
  value,
  member: null,
  callee: "Loc.Get",
  parameter: 0,
  ...site,
});

it("summarizes kind-named enums first and groups enum arguments by enum", () => {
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

it("counts distinct values for ranked groups and preserves the first tied groups", () => {
  const argumentsAtTiedSites = Array.from({ length: 35 }, (_, index) =>
    argument(`External.Kind${String(index)}`, "0"),
  );
  const late = argument("App.LateKind", "1");
  const report: ManagedFeatureInventory = {
    artifact: { path: "/artifacts/App.exe", sha256: SHA, bytes: 4096 },
    enums: [],
    enum_arguments: [
      ...argumentsAtTiedSites,
      late,
      { ...late, value: "2", defined_here: true },
      { ...late, value: "2" },
    ],
    guid_literals: [],
    coverage: { status: "complete", methods: 1, undecoded_methods: 0 },
    limitations: [],
  };
  const parent = parentFor(report);
  const result = projectAnalysisView(parent, { kind: "summary" });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    summary: {
      enum_argument_groups: [
        {
          enum: "App.LateKind",
          defined_here: false,
          sites: 3,
          distinct_values: 2,
        },
        ...argumentsAtTiedSites.slice(0, 31).map((row) => ({
          enum: row.enum,
          defined_here: false,
          sites: 1,
          distinct_values: 1,
        })),
      ],
      enum_argument_group_count: 36,
      enum_argument_count: 38,
    },
    limitations: expect.arrayContaining([
      `The summary lists 32 of 36 enum argument groups; inspect parent Evidence ${parent.evidenceId} for the rest.`,
    ]),
  });
});

it.each([
  {
    phase: "group ranking",
    differentGroupPerRow: true,
    checkpoints: [[129], [129], [129]],
  },
  {
    phase: "distinct-value counting",
    differentGroupPerRow: false,
    checkpoints: [
      [129, 1],
      [129, 65],
    ],
  },
])(
  "can stop $phase before finishing the summary",
  ({ differentGroupPerRow, checkpoints }) => {
    const report: ManagedFeatureInventory = {
      artifact: { path: "/artifacts/App.exe", sha256: SHA, bytes: 4096 },
      enums: [],
      enum_arguments: Array.from({ length: 129 }, (_, index) =>
        argument(
          differentGroupPerRow ? `App.Kind${String(index)}` : "App.Kind",
          String(index),
        ),
      ),
      guid_literals: [],
      coverage: { status: "complete", methods: 1, undecoded_methods: 0 },
      limitations: [],
    };
    const parent = parentFor(report);
    const rows = report.enum_arguments;
    const iterate = rows[Symbol.iterator].bind(rows);
    const passes: { visited: number }[] = [];
    Object.defineProperty(rows, Symbol.iterator, {
      value: function* () {
        const pass = { visited: 0 };
        passes.push(pass);
        for (const row of iterate()) {
          pass.visited++;
          yield row;
        }
      },
    });
    const visits = () => passes.map(({ visited }) => visited);
    const steps = readManagedFeatureSummary({
      ...parent,
      normalizedResult: report,
    });
    try {
      for (const expected of [[65], [129], ...checkpoints]) {
        let current = steps.next();
        while (expected.length === 2 && passes.length === 1 && !current.done)
          current = steps.next();
        expect(current.done).toBe(false);
        expect(visits()).toEqual(expected);
      }
    } finally {
      steps.return(undefined as never);
    }
    expect(visits()).toEqual(checkpoints.at(-1));
  },
);

it("retains the first tied enum rows after a later higher-ranked row", () => {
  const tied = Array.from({ length: 50 }, (_, index) =>
    enumNamed(`App.Enum${String(index)}`, false, 5),
  );
  const report: ManagedFeatureInventory = {
    artifact: { path: "/artifacts/App.exe", sha256: SHA, bytes: 4096 },
    enums: [...tied, enumNamed("App.SelectedKind", true, 0)],
    enum_arguments: [],
    guid_literals: [],
    coverage: { status: "complete", methods: 1, undecoded_methods: 0 },
    limitations: [],
  };
  const result = projectAnalysisView(parentFor(report), { kind: "summary" });
  expect(result).toMatchObject({
    ok: true,
    value: {
      summary: {
        enum_count: 51,
        enums: [
          { type: "App.SelectedKind" },
          ...tied.slice(0, 47).map(({ type }) => ({ type })),
        ],
      },
    },
  });
});

it("keeps the validation path for malformed enum member values", () => {
  const report: ManagedFeatureInventory = {
    artifact: { path: "/artifacts/App.exe", sha256: SHA, bytes: 4096 },
    enums: [enumNamed("App.Kind", true, 1)],
    enum_arguments: [],
    guid_literals: [],
    coverage: { status: "complete", methods: 1, undecoded_methods: 0 },
    limitations: [],
  };
  const parent = parentFor(report);
  const result = projectAnalysisView(
    {
      ...parent,
      normalizedResult: {
        ...report,
        enums: [
          { ...report.enums[0], members: [{ name: "A", value: "invalid" }] },
        ],
      },
    },
    { kind: "summary" },
  );
  expect(result).toMatchObject({
    ok: false,
    error: {
      issues: expect.arrayContaining([
        expect.objectContaining({
          path: [
            "source",
            "normalized_result",
            "enums",
            0,
            "members",
            0,
            "value",
          ],
        }),
      ]),
    },
  });
});
