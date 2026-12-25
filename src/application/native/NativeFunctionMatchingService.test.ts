import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { unknownTarget } from "../../domain/targetIdentity.js";
import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import { matchNativeFunctions } from "./NativeFunctionMatchingService.js";
import { nativeFunctionMatchingSchema } from "../../domain/native/functionMatching.js";
import {
  createEvidence,
  immutableEvidence,
  type EvidenceSubjectTarget,
} from "../../domain/evidence.js";
import type { ArchitectureVariant } from "../../domain/architectureVariant.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { AnalysisResourceConstraintError } from "../../domain/analysisErrorCore.js";
import { DEFAULT_NATIVE_MATCHING_REPRESENTATION_BYTES } from "../../domain/analysisResourceLimits.js";
import { functionDossierSchema } from "../../domain/native/functionDossier.js";
import { procedureInfoSchema } from "../../domain/native/procedureInfo.js";
import { functionCfgDossier } from "../../../tests/fixtures/functionCfgDossier.js";
import {
  nativeMatchingNamedInventory as nativeMatchingInventory,
  nativeMatchingInventory as unqualifiedInventory,
  nativeMatchingDetails,
  nativeMatchingTarget,
  nativeMatchingProvider,
} from "../../../tests/fixtures/nativeFunctionMatching.js";

const compare = async (input: unknown) => {
  const result = await matchNativeFunctions(input);
  if (!result.ok) throw result.error;
  return {
    ...result.value,
    report: nativeFunctionMatchingSchema.parse(
      result.value.evidence.normalized_result,
    ),
  };
};

it("retains transitive provenance without treating dependencies as native observations and fails closed for a missing ancestor", async () => {
  const ancestor = createEvidence(
    unknownTarget("not-observed"),
    nativeMatchingProvider,
    {
      operation: "fixture_provenance",
      parameters: {},
      result: { provenance: "Synthetic ancestor" },
    },
  );
  const dependency = createEvidence(
    unknownTarget("not-observed"),
    nativeMatchingProvider,
    {
      operation: "fixture_dependency",
      parameters: {},
      result: { provenance: "Synthetic dependency" },
      evidenceLinks: [ancestor.evidence_id],
    },
  );
  const left = nativeMatchingInventory(
    "1",
    [{ address: "0x10", value: "main" }],
    [dependency.evidence_id],
  );
  const right = nativeMatchingInventory(
    "2",
    [{ address: "0x20", value: "main" }],
    [dependency.evidence_id],
  );
  const dependencies = new Map(
    [ancestor, dependency].map((record) => [record.evidence_id, record]),
  );
  const result = await matchNativeFunctions({ left, right }, undefined, (id) =>
    dependencies.get(id),
  );
  if (!result.ok) throw result.error;
  expect(
    new Set(result.value.sources.map((record) => record.evidence_id)),
  ).toEqual(
    new Set(
      [left, right, dependency, ancestor].map((record) => record.evidence_id),
    ),
  );
  expect(new Set(result.value.evidence.evidence_links)).toEqual(
    new Set([left.evidence_id, right.evidence_id]),
  );
  expect(
    nativeFunctionMatchingSchema.parse(result.value.evidence.normalized_result)
      .summary.matched,
  ).toBe(1);
  const missing = await matchNativeFunctions({ left, right }, undefined, (id) =>
    id === dependency.evidence_id ? dependency : undefined,
  );
  if (missing.ok) throw new Error("Missing ancestor accepted");
  expect(missing.error).toMatchObject({
    evidenceId: ancestor.evidence_id,
    reason: "missing",
  });
});

it("preserves contradictory symbol origins from inventory/name facts or multiple name observations, independently of byte correspondence", async () => {
  const observe = (operation: string, generated: boolean) =>
    createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
      operation,
      parameters: {},
      result: [
        {
          address: "0x10",
          value: "same_name",
          symbol: {
            primary: true,
            dynamic: generated,
            external: false,
            type: "function",
            source: generated ? "default" : "user_defined",
          },
        },
      ],
    });
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "same_name" },
  ]);
  for (const [left, names] of [
    [observe("list_procedures", false), [observe("list_names", true)]],
    [observe("list_procedures", true), [observe("list_names", false)]],
    [
      unqualifiedInventory("1", [{ address: "0x10", value: "same_name" }]),
      [observe("list_names", false), observe("list_names", true)],
    ],
    [
      unqualifiedInventory("1", [{ address: "0x10", value: "same_name" }]),
      [observe("list_names", true), observe("list_names", false)],
    ],
  ] as const) {
    for (const withBytes of [false, true]) {
      const { report } = await compare({
        left,
        right,
        left_observations: [
          ...names,
          ...(withBytes ? nativeMatchingDetails("1", "0x10", "c3") : []),
        ],
        right_observations: withBytes
          ? nativeMatchingDetails("2", "0x20", "c3")
          : [],
      });
      expect(report.summary.matched).toBe(withBytes ? 1 : 0);
      expect(report.matches[0]!.basis).toBe(
        withBytes ? "identical-bytes" : null,
      );
      const member = report.matches[0]!.left[0]!;
      expect(member.limitations).toContainEqual(
        expect.stringMatching(
          /conflicting generated and named symbol-origin.*exact-name matching is unavailable.*complete body bytes remain eligible/iu,
        ),
      );
      expect(member.limitations.join(" ")).not.toContain(
        "Symbol origin unavailable",
      );
      for (const source of names)
        expect(member.evidence_links).toContain(source.evidence_id);
    }
  }
});

it.each(["literals-only", "omissions-only", "paired", "unsupported"])(
  "admits Swift literal facts and their coverage together (%s)",
  async (coverage) => {
    const detail = nativeMatchingDetails("1", "0x10", "0102", true)[0]!;
    const dossier = functionDossierSchema.parse(detail.normalized_result);
    delete dossier.swift_string_literals;
    delete dossier.swift_string_literal_omissions;
    const observed = createEvidence(
      nativeMatchingTarget("1"),
      nativeMatchingProvider,
      {
        operation: "analyze_function",
        parameters: { procedure: "0x10" },
        result: {
          ...dossier,
          ...(coverage === "literals-only" || coverage === "paired"
            ? { swift_string_literals: [] }
            : {}),
          ...(coverage === "omissions-only" || coverage === "paired"
            ? { swift_string_literal_omissions: [] }
            : {}),
        },
      },
    );
    const result = await matchNativeFunctions({
      left: nativeMatchingInventory("1", [{ address: "0x10", value: "main" }]),
      right: nativeMatchingInventory("2", [{ address: "0x20", value: "main" }]),
      left_observations: [observed],
    });
    expect(result.ok).toBe(coverage === "paired" || coverage === "unsupported");
    if (!result.ok) expect(result.error._tag).toBe("EvidenceIntegrityError");
  },
);

it.each([
  { entryOffset: 0n, candidates: 1, connected: true },
  { entryOffset: 0x10n, candidates: 1, connected: false },
  { entryOffset: 1n, candidates: 0, connected: false },
])(
  "binds structural candidates to the observed CFG entry: $entryOffset",
  async ({ entryOffset, candidates, connected }) => {
    const profile = createAnalysisProfile(nativeMatchingProvider, {
      fixture: "rooted-structural-candidates",
    });
    const observation = (side: "1" | "2", offset: bigint, name: string) => {
      const value = functionCfgDossier(
        side === "1" ? 0x1000n : 0x2000n,
        offset,
      );
      value.procedure.name = name;
      value.referenced_strings = [
        {
          address: "0x9000",
          source_address: value.procedure.address,
          value: "informative marker",
        },
      ];
      return createEvidence(
        nativeMatchingTarget(side),
        nativeMatchingProvider,
        {
          operation: "analyze_function",
          parameters: { procedure: value.procedure.address },
          result: value,
          analysisProfile: profile,
          relationshipCoverage: { status: "complete" },
        },
      );
    };
    const left = observation("1", 0n, "old_behavior");
    const right = observation("2", entryOffset, "new_behavior");
    const rightAddress = `0x${(0x2000n + entryOffset).toString(16)}`;
    const inventory = (side: "1" | "2", address: string, value: string) =>
      createEvidence(nativeMatchingTarget(side), nativeMatchingProvider, {
        operation: "list_procedures",
        parameters: {},
        result: [{ address, value }],
        analysisProfile: profile,
      });
    const { report } = await compare({
      left: inventory("1", "0x1000", "old_behavior"),
      right: inventory("2", rightAddress, "new_behavior"),
      left_observations: [left],
      right_observations: [right],
    });
    expect(report.source_coverage.left_structural_candidates).toBe(1);
    expect(report.source_coverage.right_structural_candidates).toBe(candidates);
    expect(report.summary).toEqual({
      matched: 0,
      only_left: connected ? 0 : 1,
      only_right: connected ? 0 : 1,
      unresolved: connected ? 1 : 0,
    });
  },
);

it.each(["", "ram:"])(
  "keeps informative %s CFG/call/string fingerprints as unresolved candidates and refuses incomplete structural observations",
  async (space) => {
    const profile = createAnalysisProfile(nativeMatchingProvider, {
      fixture: "structural-candidates-v1",
    });
    const observe = (
      side: "1" | "2",
      operation: string,
      result: Parameters<typeof createEvidence>[2]["result"],
      complete = true,
    ) =>
      createEvidence(nativeMatchingTarget(side), nativeMatchingProvider, {
        operation,
        parameters: {},
        result,
        analysisProfile: profile,
        relationshipCoverage: complete
          ? { status: "complete" }
          : {
              status: "unknown",
              reason: "Missing direct call coverage",
              limited_directions: ["callers", "callees"],
            },
      });
    const left = observe("1", "list_procedures", [
      { address: `${space}0x10`, value: "old_behavior" },
    ]);
    const right = observe("2", "list_procedures", [
      { address: `${space}0x20`, value: "new_behavior" },
    ]);
    const dossier = (side: "1" | "2", address: string) => {
      const value = functionDossierSchema.parse(
        nativeMatchingDetails(side, address, "0102", true)[0]!
          .normalized_result,
      );
      value.basic_blocks = [
        {
          start: address,
          end: `0x${(BigInt(address) + 2n).toString(16)}`,
          successors: [],
        },
      ];
      value.callees = [
        {
          address: "0x500",
          name: "puts",
          symbol: {
            primary: true,
            dynamic: false,
            external: true,
            type: "function",
            source: "imported",
          },
          classification: null,
          body: { available: false, reason: "Synthetic external target" },
        },
      ];
      value.unresolved_calls = [];
      value.referenced_strings = [
        { address: "0x900", value: "marker", source_address: address },
      ];
      value.procedure.address = `${space}${address}`;
      if (value.procedure.body.available)
        value.procedure.body.ranges = value.procedure.body.ranges.map(
          (range) => ({
            start: `${space}${range.start}`,
            end: `${space}${range.end}`,
          }),
        );
      value.basic_blocks = value.basic_blocks.map((block) => ({
        start: `${space}${block.start}`,
        end: `${space}${block.end}`,
        successors: block.successors.map((successor) => `${space}${successor}`),
      }));
      value.referenced_strings[0]!.source_address = `${space}${address}`;
      return value;
    };
    const l = dossier("1", "0x10"),
      r = dossier("2", "0x20");
    const compareDossier = (value: typeof l, complete = true) =>
      compare({
        left,
        right,
        left_observations: [observe("1", "analyze_function", value, complete)],
        right_observations: [observe("2", "analyze_function", r)],
      });
    const { report } = await compareDossier(l);
    expect(report.summary).toEqual({
      matched: 0,
      only_left: 0,
      only_right: 0,
      unresolved: 1,
    });
    expect(report.matches[0]?.left[0]?.structural_candidate_sha256).toMatch(
      /^[a-f0-9]{64}$/u,
    );
    expect(report.matches[0]?.left[0]?.structural_candidate_sha256).toBe(
      report.matches[0]?.right[0]?.structural_candidate_sha256,
    );
    expect(report.matches[0]?.compare_functions_input).toBeNull();
    const unknownOrigin = dossier("1", "0x10");
    if (unknownOrigin.callees[0] === undefined)
      throw new Error("Missing fixture callee");
    unknownOrigin.callees[0].symbol = null;
    const unqualified = await compareDossier(unknownOrigin);
    expect(unqualified.report.source_coverage.left_structural_candidates).toBe(
      0,
    );
    const incomplete = await compareDossier(l, false);
    expect(incomplete.report.summary.unresolved).toBe(0);
    expect(incomplete.report.source_coverage.left_structural_candidates).toBe(
      0,
    );
    const legacy = { ...l };
    delete legacy.facet_availability;
    const missingFacets = await compareDossier(legacy);
    expect(
      missingFacets.report.source_coverage.left_structural_candidates,
    ).toBe(0);
    expect(missingFacets.report.summary.unresolved).toBe(0);
    l.callees = [];
    l.referenced_strings = [];
    r.callees = [];
    r.referenced_strings = [];
    const uninformative = await compareDossier(l);
    expect(
      uninformative.report.source_coverage.left_structural_candidates,
    ).toBe(0);
    expect(uninformative.report.summary.unresolved).toBe(0);
  },
);

it("matches symbols before bytes, retains exact renamed bytes, changed pairs, unpaired observations and duplicate candidates", async () => {
  const left = nativeMatchingInventory("1", [
    { address: "0x1000", value: "stable" },
    { address: "0x1010", value: "changed" },
    { address: "0x1020", value: "old_name" },
    { address: "0x1030", value: "removed_observation" },
    { address: "0x1040", value: "duplicate" },
    { address: "0x1050", value: "duplicate" },
  ]);
  const right = nativeMatchingInventory("2", [
    { address: "0x2000", value: "stable" },
    { address: "0x2010", value: "changed" },
    { address: "0x2020", value: "renamed" },
    { address: "0x2030", value: "added_observation" },
    { address: "0x2040", value: "duplicate" },
  ]);
  const result = await compare({
    left,
    right,
    left_observations: [
      ...nativeMatchingDetails("1", "0x1010", "0102"),
      ...nativeMatchingDetails("1", "0x1020", "030405", true),
    ],
    right_observations: [
      ...nativeMatchingDetails("2", "0x2010", "aabb"),
      ...nativeMatchingDetails("2", "0x2020", "030405", true),
    ],
  });
  expect(result.report.summary).toEqual({
    matched: 3,
    only_left: 1,
    only_right: 1,
    unresolved: 1,
  });
  const renamed = result.report.matches.find(
    (row) => row.basis === "identical-bytes",
  )!;
  expect(renamed.left[0]).toMatchObject({
    name: "old_name",
    body_bytes: 3,
    body_sha256: createHash("sha256")
      .update(Buffer.from("030405", "hex"))
      .digest("hex"),
  });
  expect(renamed.right[0]?.name).toBe("renamed");
  expect(renamed.compare_functions_input?.left.evidence_id).toBe(
    renamed.left[0]?.dossier_evidence_id,
  );
  expect(
    result.report.matches.find((row) => row.left[0]?.name === "changed"),
  ).toMatchObject({ state: "matched", basis: "exact-symbol" });
  expect(
    result.report.matches.find((row) => row.state === "unresolved"),
  ).toMatchObject({
    left: [expect.anything(), expect.anything()],
    right: [expect.anything()],
  });
  expect(new Set(result.evidence.evidence_links)).toEqual(
    new Set(result.sources.map((x) => x.evidence_id)),
  );
  expect(result.report.limitations.join(" ")).toContain("never prove absence");
});

it("does not force repeated identical-byte candidates after an exact name consumes an alias", async () => {
  const left = nativeMatchingInventory("1", [
    { address: "0x10", value: "known" },
    { address: "0x20", value: "FUN_20" },
  ]);
  const right = nativeMatchingInventory("2", [
    { address: "0x30", value: "known" },
    { address: "0x40", value: "FUN_40" },
  ]);
  const { report } = await compare({
    left,
    right,
    left_observations: [
      ...nativeMatchingDetails("1", "0x10", "c3"),
      ...nativeMatchingDetails("1", "0x20", "c3"),
    ],
    right_observations: [
      ...nativeMatchingDetails("2", "0x30", "c3"),
      ...nativeMatchingDetails("2", "0x40", "c3"),
    ],
  });
  expect(report.summary).toEqual({
    matched: 1,
    unresolved: 1,
    only_left: 0,
    only_right: 0,
  });
  expect(
    report.matches.find((x) => x.state === "unresolved")?.left[0]?.name,
  ).toBe("FUN_20");
});

it("reconstructs discontiguous bodies from adjacent byte reads without next-procedure guesses and keeps address-space/64-bit identity", async () => {
  const address = "ram:0xfffffffffffffff0";
  const left = nativeMatchingInventory("1", [{ address, value: "FUN_f0" }]);
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "FUN_20" },
  ]);
  const body = {
    available: true,
    provenance: "synthetic noncontiguous body",
    ranges: [
      { start: address, end: "ram:0xfffffffffffffff1" },
      { start: "ram:0xfffffffffffffff8", end: "ram:0xfffffffffffffff8" },
    ],
    total_bytes: 3,
    span_bytes: 9,
    non_contiguous: true,
    contains_entry: true,
  };
  const info = createEvidence(
    nativeMatchingTarget("1"),
    nativeMatchingProvider,
    {
      operation: "procedure_info",
      parameters: {},
      result: {
        name: "a",
        entrypoint: address,
        basicblock_count: 1,
        length: 3,
        signature: null,
        locals: [],
        classification: null,
        body,
      },
    },
  );
  const read = (address: string, hex: string) =>
    createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
      operation: "read_bytes",
      parameters: {},
      result: {
        address,
        requested_bytes: hex.length / 2,
        returned_bytes: hex.length / 2,
        bytes_hex: hex,
        complete: true,
      },
    });
  const rightDetails = nativeMatchingDetails("2", "0x20", "010203");
  const { report } = await compare({
    left,
    right,
    left_observations: [
      info,
      read(address, "01"),
      read("ram:0xfffffffffffffff1", "02"),
      read("ram:0xfffffffffffffff8", "03"),
    ],
    right_observations: rightDetails,
  });
  expect(report.summary.matched).toBe(0);
  expect(report.matches[0]?.left[0]).toMatchObject({
    address,
    body_bytes: 3,
    body_sha256: createHash("sha256")
      .update(Buffer.from("010203", "hex"))
      .digest("hex"),
  });
});

it("preserves byte correspondence when consistent dossiers differ only in request identity, without choosing an arbitrary dossier", async () => {
  const left = nativeMatchingInventory("1", [
    { address: "0x10", value: "old_name" },
  ]);
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "new_name" },
  ]);
  const leftDetails = nativeMatchingDetails("1", "0x10", "0102", true);
  const another = createEvidence(
    nativeMatchingTarget("1"),
    nativeMatchingProvider,
    {
      operation: "analyze_function",
      parameters: { procedure: "old_name" },
      result: leftDetails[0]!.normalized_result,
      relationshipCoverage: { status: "complete" },
    },
  );
  for (const observations of [
    [...leftDetails, another],
    [another, ...leftDetails],
  ]) {
    const { report } = await compare({
      left,
      right,
      left_observations: observations,
      right_observations: nativeMatchingDetails("2", "0x20", "0102", true),
    });
    expect(report.summary.matched).toBe(1);
    expect(report.matches[0]).toMatchObject({
      basis: "identical-bytes",
      compare_functions_input: null,
      left: [
        {
          dossier_evidence_id: null,
          body_bytes: 2,
          body_sha256: createHash("sha256")
            .update(Buffer.from("0102", "hex"))
            .digest("hex"),
        },
      ],
    });
    expect(report.matches[0]!.left[0]!.evidence_links).toContain(
      another.evidence_id,
    );
  }
  const conflicting = nativeMatchingDetails("1", "0x10", "010203", true)[0]!;
  const { report } = await compare({
    left,
    right,
    left_observations: [...leftDetails, conflicting],
    right_observations: nativeMatchingDetails("2", "0x20", "0102", true),
  });
  expect(report.summary.matched).toBe(0);
  expect(report.matches[0]!.left[0]!.body_sha256).toBeNull();
});

it("rejects repeated per-occurrence source-link expansion within the shared representation budget", async () => {
  const base = nativeMatchingDetails("1", "0x10", "c3")[0]!;
  const observations = Array.from({ length: 250 }, (_, observation) =>
    createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
      operation: "procedure_info",
      parameters: { procedure: "0x10", observation },
      result: base.normalized_result,
    }),
  );
  const result = await matchNativeFunctions({
    left: nativeMatchingInventory(
      "1",
      Array.from({ length: 1000 }, (_, i) => ({
        address: "0x10",
        value: `alias_${i}`,
      })),
    ),
    right: nativeMatchingInventory("2", []),
    left_observations: observations,
  });
  expect(result.ok).toBe(false);
  if (!result.ok)
    expect(result.error._tag).toBe("AnalysisResourceConstraintError");
});

it("retains missing bytes and conflicting overlapping observations as unknown instead of exact matches", async () => {
  const left = nativeMatchingInventory("1", [
    { address: "0x10", value: "FUN_10" },
  ]);
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "FUN_20" },
  ]);
  const observations = [
    ...nativeMatchingDetails("1", "0x10", "0102"),
    nativeMatchingDetails("1", "0x10", "ffff")[1]!,
  ];
  const { report } = await compare({
    left,
    right,
    left_observations: observations,
    right_observations: nativeMatchingDetails("2", "0x20", "0102"),
  });
  expect(report.summary.matched).toBe(0);
  expect(report.matches[0]?.left[0]?.body_sha256).toBeNull();
});

it("composes consistent overlapping and partial byte reads without losing complete body coverage", async () => {
  const left = nativeMatchingInventory("1", [
    { address: "0x10", value: "FUN_10" },
  ]);
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "FUN_20" },
  ]);
  const info = nativeMatchingDetails("1", "0x10", "01020304")[0]!;
  const read = (address: string, hex: string, requested = hex.length / 2) =>
    createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
      operation: "read_bytes",
      parameters: { address, length: requested },
      result: {
        address,
        requested_bytes: requested,
        returned_bytes: hex.length / 2,
        bytes_hex: hex,
        complete: requested === hex.length / 2,
      },
    });
  const { report } = await compare({
    left,
    right,
    left_observations: [
      info,
      read("0x10", "010203", 6),
      read("0x11", "020304"),
    ],
    right_observations: nativeMatchingDetails("2", "0x20", "01020304"),
  });
  expect(report.summary.matched).toBe(1);
  expect(report.source_coverage).toMatchObject({
    status: "complete-within-inputs",
    left_byte_fingerprints: 1,
    right_byte_fingerprints: 1,
    left_inventory_completeness: "unknown",
  });
});

it("pairs proven literal symbols and preserves unknown or generated origins", async () => {
  const entries = [
    { address: "0x10", value: "FUN_10" },
    { address: "0x20", value: "dynamic_name" },
    { address: "0x30", value: "default_name" },
    { address: "0x40", value: "EntryPoint" },
    { address: "0x50", value: "reported_name" },
  ];
  const named = (
    address: string,
    value: string,
    source: "user_defined" | "analysis" | "default",
    dynamic = false,
  ) => ({
    address,
    value,
    symbol: {
      primary: true,
      dynamic,
      external: false,
      type: "function",
      source,
    },
  });
  const alias = named("0x50", "other_alias", "user_defined");
  const names = (side: "1" | "2") =>
    createEvidence(nativeMatchingTarget(side), nativeMatchingProvider, {
      operation: "list_names",
      parameters: {},
      result: [
        named("0x10", "FUN_10", "user_defined"),
        named("0x20", "dynamic_name", "analysis", true),
        named("0x30", "default_name", "default"),
        ...(side === "1"
          ? [{ ...alias, symbol: { ...alias.symbol, primary: false } }]
          : []),
      ],
    });
  const leftNames = names("1");
  const rightNames = names("2");
  const { report } = await compare({
    left: unqualifiedInventory("1", entries),
    right: unqualifiedInventory("2", entries),
    left_observations: [leftNames],
    right_observations: [rightNames],
  });
  expect(report.summary).toEqual({
    matched: 1,
    only_left: 4,
    only_right: 4,
    unresolved: 0,
  });
  expect(report.matches.find(({ state }) => state === "matched")).toMatchObject(
    {
      basis: "exact-symbol",
      left: [
        {
          name: "FUN_10",
          evidence_links: expect.arrayContaining([leftNames.evidence_id]),
        },
      ],
      right: [
        {
          name: "FUN_10",
          evidence_links: expect.arrayContaining([rightNames.evidence_id]),
        },
      ],
    },
  );
  const leftMembers = report.matches.flatMap(({ left }) => left);
  for (const name of ["EntryPoint", "reported_name"]) {
    expect(leftMembers.find((member) => member.name === name)).toMatchObject({
      limitations: expect.arrayContaining([
        "Symbol origin unavailable; exact-name matching is unavailable. Independent complete body bytes remain eligible.",
      ]),
    });
  }
  expect(
    leftMembers.find(({ name }) => name === "reported_name")?.evidence_links,
  ).toContain(leftNames.evidence_id);
});

it("pairs an imported entry symbol but not an entry point the loader named", async () => {
  const entry = (loaderNamed: boolean) => (side: "1" | "2") => {
    const row = ghidraRow(side, 0);
    return [
      {
        ...row,
        value: "entry",
        symbol: {
          ...row.symbol,
          ...(loaderNamed ? { loader_role: "entry-point" } : {}),
        },
      },
    ];
  };
  const summary = async (loaderNamed: boolean) => {
    const { references, lookup } = retainedInventories(entry(loaderNamed));
    const result = await matchNativeFunctions(references, undefined, lookup);
    if (!result.ok) throw result.error;
    return nativeFunctionMatchingSchema.parse(
      result.value.evidence.normalized_result,
    ).summary;
  };
  expect(await summary(false)).toMatchObject({ matched: 1, only_left: 0 });
  expect(await summary(true)).toMatchObject({
    matched: 0,
    only_left: 1,
    only_right: 1,
  });
});

it("assigns source authentication, role selection, context, and lookup failures to their owning boundary", async () => {
  const left = nativeMatchingInventory("1", [
    { address: "0x10", value: "main" },
  ]);
  const cases = [
    {
      input: { left: { ...left, normalized_result: [] }, right: left },
      tag: "EvidenceIntegrityError",
    },
    {
      input: { left: nativeMatchingDetails("1", "0x10", "c3")[0], right: left },
      tag: "AnalysisInputError",
      path: ["left"],
    },
    {
      input: {
        left,
        right: left,
        left_observations: nativeMatchingDetails("2", "0x10", "c3"),
      },
      tag: "AnalysisInputError",
      path: ["left_observations", 0],
    },
    {
      input: {
        left: nativeMatchingInventory("1", [
          { address: "not-an-address", value: "main" },
        ]),
        right: left,
      },
      tag: "EvidenceIntegrityError",
    },
    {
      input: { left, right: left, left_observations: [left] },
      tag: "AnalysisInputError",
      path: ["left_observations", 0],
    },
    {
      input: {
        left,
        right: left,
        left_observations: [
          createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
            operation: "procedure_info",
            parameters: { procedure: "0x10" },
            result: {
              ...procedureInfoSchema.parse(
                nativeMatchingDetails("1", "0x10", "c3")[0]!.normalized_result,
              ),
              entrypoint: "not-an-address",
            },
          }),
        ],
      },
      tag: "EvidenceIntegrityError",
    },
    {
      input: {
        left,
        right: left,
        left_observations: [
          { kind: "retained-evidence", evidence_id: `ev_${"a".repeat(64)}` },
        ],
      },
      tag: "EvidenceIntegrityError",
      evidenceId: `ev_${"a".repeat(64)}`,
      reason: "missing",
    },
  ] as const;
  for (const { input, tag, ...expected } of cases) {
    const result = await matchNativeFunctions(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error._tag).toBe(tag);
      if ("path" in expected) {
        expect(result.error).toMatchObject({
          issues: expect.arrayContaining([
            expect.objectContaining({ path: expected.path }),
          ]),
        });
      }
      if ("evidenceId" in expected)
        expect(result.error).toMatchObject({
          evidenceId: expected.evidenceId,
          reason: expected.reason,
        });
    }
  }
});

it("cooperatively preserves the exact cancellation reason and rejects expansion before cloning oversized input", async () => {
  const controller = new AbortController(),
    reason = new Error("stop matching");
  const left = nativeMatchingInventory(
    "1",
    Array.from({ length: 2000 }, (_, i) => ({
      address: `0x${i.toString(16)}`,
      value: `item${i}`,
    })),
  );
  const pending = matchNativeFunctions(
    { left, right: left },
    { signal: controller.signal },
  );
  setImmediate(() => controller.abort(reason));
  const cancelled = await pending;
  expect(cancelled.ok).toBe(false);
  if (!cancelled.ok) {
    expect(cancelled.error._tag).toBe("AnalysisCancelledError");
    expect(cancelled.error.cause).toBe(reason);
  }
  const large = await matchNativeFunctions({
    left: { padding: "x".repeat(26 * 1024 * 1024) },
    right: left,
  });
  expect(large.ok).toBe(false);
  if (!large.ok)
    expect(large.error._tag).toBe("AnalysisResourceConstraintError");
});

const retainedInventories = (
  rows: (side: "1" | "2") => readonly Record<string, unknown>[],
) => {
  const [left, right] = (["1", "2"] as const).map((side) =>
    immutableEvidence(
      createEvidence(nativeMatchingTarget(side), nativeMatchingProvider, {
        operation: "list_procedures",
        parameters: {},
        result: rows(side),
      }),
    ),
  );
  const ledger = new Map([left!, right!].map((x) => [x.evidence_id, x]));
  const reference = (record: { evidence_id: string }) => ({
    kind: "retained-evidence" as const,
    evidence_id: record.evidence_id,
  });
  return {
    left: left!,
    right: right!,
    references: { left: reference(left!), right: reference(right!) },
    lookup: (id: string) => ledger.get(id),
  };
};
const ghidraRow = (side: "1" | "2", index: number) => ({
  address: `0x${(0x400000 + index * 16 + (side === "2" ? 8 : 0)).toString(16)}`,
  value: `subsystem_function_${index}`,
  symbol: {
    primary: true,
    dynamic: false,
    external: false,
    type: "Function",
    source: "imported",
  },
  procedure: { external: false, thunk: false, thunk_target: null },
});

it("charges a borrowed retained inventory for its emitted members, not its resident payload", async () => {
  const resident = "r".repeat(40_000);
  const { left, right, references, lookup } = retainedInventories((side) =>
    Array.from({ length: 1000 }, (_, i) => ({
      ...ghidraRow(side, i),
      provider_note: resident,
    })),
  );
  const borrowed = await matchNativeFunctions(references, undefined, lookup);
  if (!borrowed.ok) throw borrowed.error;
  expect(
    nativeFunctionMatchingSchema.parse(
      borrowed.value.evidence.normalized_result,
    ).summary.matched,
  ).toBe(1000);
  const inline = await matchNativeFunctions({
    left: structuredClone(left),
    right: structuredClone(right),
  });
  expect(inline.ok).toBe(false);
  if (!inline.ok)
    expect(inline.error._tag).toBe("AnalysisResourceConstraintError");
});

it("still charges a borrowed inventory's envelope, which matching copies into its result", async () => {
  const record = (side: "1" | "2", limitations: readonly string[]) =>
    immutableEvidence(
      createEvidence(nativeMatchingTarget(side), nativeMatchingProvider, {
        operation: "list_procedures",
        parameters: {},
        result: [ghidraRow(side, 0)],
        limitations: [...limitations],
      }),
    );
  const left = record(
      "1",
      Array.from({ length: 25 }, (_, i) => `${"l".repeat(1024 * 1024)}${i}`),
    ),
    right = record("2", []);
  const ledger = new Map([left, right].map((x) => [x.evidence_id, x]));
  const refused = await matchNativeFunctions(
    {
      left: { kind: "retained-evidence", evidence_id: left.evidence_id },
      right: { kind: "retained-evidence", evidence_id: right.evidence_id },
    },
    undefined,
    (id) => ledger.get(id),
  );
  expect(refused.ok).toBe(false);
  if (!refused.ok)
    expect(refused.error._tag).toBe("AnalysisResourceConstraintError");
});

it("matches 20,000 retained Ghidra-shaped rows per side and refuses an oversized side before parsing its rows", async () => {
  const large = retainedInventories((side) =>
    Array.from({ length: 20_000 }, (_, i) => ghidraRow(side, i)),
  );
  const matched = await matchNativeFunctions(
    large.references,
    undefined,
    large.lookup,
  );
  if (!matched.ok) throw matched.error;
  expect(
    nativeFunctionMatchingSchema.parse(matched.value.evidence.normalized_result)
      .summary,
  ).toEqual({ matched: 20_000, only_left: 0, only_right: 0, unresolved: 0 });
  const oversized = retainedInventories((side) => [
    ...Array.from({ length: 50_000 }, (_, i) => ghidraRow(side, i)),
    { address: "not an address", value: 1 },
  ]);
  const refused = await matchNativeFunctions(
    oversized.references,
    undefined,
    oversized.lookup,
  );
  expect(refused.ok).toBe(false);
  if (!refused.ok)
    expect(refused.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      reportedLimits: {
        maximum_bytes: DEFAULT_NATIVE_MATCHING_REPRESENTATION_BYTES,
      },
      retryable: false,
    });
});

it("enforces the caller-resolved representation allowance and names its setting", async () => {
  const rows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      address: `0x${(0x1000 + i * 16).toString(16)}`,
      value: `function_${i}`,
    }));
  const small = {
    left: nativeMatchingInventory("1", rows(100)),
    right: nativeMatchingInventory("2", rows(100)),
  };
  const lowered = await matchNativeFunctions(small, {
    representationAllowance: { maximumBytes: 64 * 1024, source: "runtime" },
  });
  if (lowered.ok) throw new Error("Lowered allowance admitted the request");
  expect(lowered.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    reportedLimits: { maximum_bytes: 64 * 1024 },
    retryable: false,
    limit: {
      setting: "native.matching_representation_bytes",
      effective_value: 64 * 1024,
      source: "runtime",
      unit: "bytes",
      minimum: 1,
      maximum: 1024 * 1024 * 1024,
      applies_at: "next_operation",
      agent_editable: true,
    },
  });
  if (!(lowered.error instanceof AnalysisResourceConstraintError))
    throw lowered.error;
  const continuingRecovery = projectAnalysisError(lowered.error).remediation
    .action;
  expect(continuingRecovery).toContain("update_analysis_settings");
  expect(continuingRecovery).toContain("native.matching_representation_bytes");
  expect(continuingRecovery).toContain(
    "Splitting inventories changes global name and body uniqueness",
  );
  expect(
    projectAnalysisError(lowered.error, "invocation").remediation.action,
  ).toContain("REA_NATIVE_MATCHING_REPRESENTATION_BYTES");
  expect((await matchNativeFunctions(small)).ok).toBe(true);
  const large = {
    left: nativeMatchingInventory("1", rows(15_000)),
    right: nativeMatchingInventory("2", rows(15_000)),
  };
  const refused = await matchNativeFunctions(large);
  expect(refused.ok).toBe(false);
  if (!refused.ok)
    expect(refused.error).toMatchObject({
      limit: {
        effective_value: DEFAULT_NATIVE_MATCHING_REPRESENTATION_BYTES,
        source: "default",
      },
    });
  const raised = await matchNativeFunctions(large, {
    representationAllowance: {
      maximumBytes: 256 * 1024 * 1024,
      source: "setting",
    },
  });
  if (!raised.ok) throw raised.error;
  expect(
    nativeFunctionMatchingSchema.parse(raised.value.evidence.normalized_result)
      .summary.matched,
  ).toBe(15_000);
});

it("emits every occurrence of duplicate candidates exactly once on both sides", async () => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({
    address: `0x${i.toString(16)}`,
    value: "same",
  }));
  const { report } = await compare({
    left: nativeMatchingInventory("1", entries),
    right: nativeMatchingInventory("2", entries),
  });
  expect(report.matches).toHaveLength(1);
  for (const side of ["left", "right"] as const) {
    const members = report.matches[0]?.[side];
    expect(members).toHaveLength(1000);
    expect(new Set(members?.map((member) => member.function_id)).size).toBe(
      1000,
    );
  }
});

it("normalizes accepted body range address spaces before matching byte coverage", async () => {
  const body = {
    available: true as const,
    provenance: "synthetic mixed-space body",
    ranges: [
      { start: "ram:0x10", end: "ram:0x10" },
      { start: "other%ab:0x20", end: "other%ab:0x20" },
    ],
    total_bytes: 2,
    span_bytes: null,
    non_contiguous: true,
    contains_entry: true,
  };
  const info = createEvidence(
    nativeMatchingTarget("1"),
    nativeMatchingProvider,
    {
      operation: "procedure_info",
      parameters: { procedure: "ram:0x10" },
      result: {
        name: "main",
        entrypoint: "ram:0x10",
        basicblock_count: 1,
        length: 2,
        signature: null,
        locals: [],
        classification: null,
        body,
      },
    },
  );
  const read = (address: string, value: string) =>
    createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
      operation: "read_bytes",
      parameters: {},
      result: {
        address,
        requested_bytes: 1,
        returned_bytes: 1,
        bytes_hex: value,
        complete: true,
      },
    });
  const { report } = await compare({
    left: nativeMatchingInventory("1", [
      { address: "ram:0x10", value: "main" },
    ]),
    right: nativeMatchingInventory("2", [{ address: "0x30", value: "main" }]),
    left_observations: [
      info,
      read("ram:0x10", "01"),
      read("other%AB:0x20", "02"),
    ],
  });
  expect(report.matches[0]?.left[0]?.body_sha256).toBe(
    createHash("sha256").update(Buffer.from("0102", "hex")).digest("hex"),
  );
});

it("compares repeated bodies and entry membership after address-space normalization", async () => {
  const procedure = (entrypoint: string, rangeAddress: string) =>
    createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
      operation: "procedure_info",
      parameters: { procedure: entrypoint },
      result: {
        name: "main",
        entrypoint,
        basicblock_count: 1,
        length: 2,
        signature: null,
        locals: [],
        classification: null,
        body: {
          available: true,
          provenance: "synthetic escaped-space body",
          ranges: [
            {
              start: `${rangeAddress}:0x10`,
              end: `${rangeAddress}:0x11`,
            },
          ],
          total_bytes: 2,
          span_bytes: 2,
          non_contiguous: false,
          contains_entry: true,
        },
      },
    });
  const first = procedure("ram%AB:0x10", "ram%ab");
  const equivalent = procedure("ram%ab:0x10", "ram%AB");
  const bytes = createEvidence(
    nativeMatchingTarget("1"),
    nativeMatchingProvider,
    {
      operation: "read_bytes",
      parameters: { address: "ram%AB:0x10", length: 2 },
      result: {
        address: "ram%AB:0x10",
        requested_bytes: 2,
        returned_bytes: 2,
        bytes_hex: "0102",
        complete: true,
      },
    },
  );
  const { report } = await compare({
    left: nativeMatchingInventory("1", [
      { address: "ram%AB:0x10", value: "main" },
    ]),
    right: nativeMatchingInventory("2", [{ address: "0x20", value: "main" }]),
    left_observations: [first, equivalent, bytes],
  });
  const member = report.matches[0]?.left[0];
  expect(member?.body_sha256).toBe(
    createHash("sha256").update(Buffer.from("0102", "hex")).digest("hex"),
  );
  expect(member?.limitations).not.toContain(
    "Conflicting procedure observations; body and dossier remain unknown.",
  );
  expect(member?.evidence_links).toEqual(
    expect.arrayContaining([first.evidence_id, equivalent.evidence_id]),
  );
});

it("retains zero-byte reads with unavailable addresses when no request coordinate exists", async () => {
  const info = createEvidence(
    nativeMatchingTarget("1"),
    nativeMatchingProvider,
    {
      operation: "procedure_info",
      parameters: { procedure: "0x10" },
      result: {
        name: "main",
        entrypoint: "0x10",
        basicblock_count: 1,
        length: 1,
        signature: null,
        locals: [],
        classification: null,
        body: {
          available: true,
          provenance: "synthetic body",
          ranges: [{ start: "0x10", end: "0x10" }],
          total_bytes: 1,
          span_bytes: 1,
          non_contiguous: false,
          contains_entry: true,
        },
      },
    },
  );
  const emptyRead = createEvidence(
    nativeMatchingTarget("1"),
    nativeMatchingProvider,
    {
      operation: "read_bytes",
      parameters: {},
      result: {
        address: "unavailable",
        requested_bytes: 1,
        returned_bytes: 0,
        bytes_hex: "",
        complete: false,
      },
    },
  );
  const left = nativeMatchingInventory("1", [
    { address: "0x10", value: "main" },
  ]);
  const right = nativeMatchingInventory("2", [
    { address: "0x20", value: "main" },
  ]);
  const result = await matchNativeFunctions({
    left,
    right,
    left_observations: [info, emptyRead],
  });
  if (!result.ok) throw result.error;
  const report = nativeFunctionMatchingSchema.parse(
    result.value.evidence.normalized_result,
  );
  expect(report.matches[0]?.left[0]).toMatchObject({
    body_bytes: 1,
    body_sha256: null,
  });
  expect(result.value.evidence.evidence_links).toContain(emptyRead.evidence_id);
  expect(result.value.sources.map((source) => source.evidence_id)).toContain(
    emptyRead.evidence_id,
  );
});

it("accepts an observation recorded from a renamed copy of the inventory target", async () => {
  const inventory = nativeMatchingInventory("1", [
    { address: "0x10", value: "main" },
  ]);
  const details = nativeMatchingDetails("1", "0x10", "c3");
  const info = details[0]!;
  const detail = details[1]!;
  const observeFrom = (target: Parameters<typeof createEvidence>[0]) =>
    createEvidence(target, nativeMatchingProvider, {
      operation: detail.operation,
      parameters: detail.parameters,
      result: detail.normalized_result,
    });
  const copied = observeFrom({
    ...nativeMatchingTarget("1"),
    path: "/tmp/elsewhere/renamed-copy.elf",
  });
  expect(copied.subject.identity).toEqual(inventory.subject.identity);
  expect(copied.subject).not.toEqual(inventory.subject);
  expect(copied.evidence_id).toBe(detail.evidence_id);
  const input = { left: inventory, right: inventory };
  for (const field of ["left_observations", "right_observations"] as const) {
    const original = await compare({ ...input, [field]: [info, detail] });
    const replay = await compare({ ...input, [field]: [info, copied] });
    expect(original.report.summary.matched).toBe(1);
    expect(replay.evidence.evidence_id).toBe(original.evidence.evidence_id);
    expect(replay.report).toEqual(original.report);
    expect(replay.sources).toContainEqual(copied);
  }
  const otherArchitecture = observeFrom({
    ...nativeMatchingTarget("1"),
    architecture: "arm64",
  });
  const rejected = await matchNativeFunctions({
    ...input,
    left_observations: [info, otherArchitecture],
  });
  expect(rejected).toMatchObject({
    ok: false,
    error: {
      _tag: "AnalysisInputError",
      issues: [{ path: ["left_observations", 1] }],
    },
  });
});

it.each(["left_observations", "right_observations"] as const)(
  "reports authentic mismatched provider/profile/document selections at %s without reauthentication advice",
  async (field) => {
    const inventory = nativeMatchingInventory("1", [
      { address: "0x10", value: "main" },
    ]);
    const detail = nativeMatchingDetails("1", "0x10", "c3")[0]!;
    const variants = [
      createEvidence(
        nativeMatchingTarget("1"),
        { ...nativeMatchingProvider, version: "other" },
        {
          operation: detail.operation,
          parameters: detail.parameters,
          result: detail.normalized_result,
        },
      ),
      createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
        operation: detail.operation,
        parameters: detail.parameters,
        result: detail.normalized_result,
        analysisProfile: createAnalysisProfile(nativeMatchingProvider, {
          loader: "different",
        }),
      }),
      createEvidence(nativeMatchingTarget("1"), nativeMatchingProvider, {
        operation: detail.operation,
        parameters: { ...detail.parameters, document: "another-document" },
        result: detail.normalized_result,
      }),
    ];
    for (const observation of variants) {
      const result = await matchNativeFunctions({
        left: inventory,
        right: inventory,
        [field]: [detail, observation],
      });
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisInputError", issues: [{ path: [field, 1] }] },
      });
    }
    const restored = await compare({
      left: inventory,
      right: inventory,
      [field]: [detail],
    });
    expect(restored.report.summary.matched).toBe(1);
  },
);

it("matches identical ARM bodies according to each view's selected instruction mode", async () => {
  const side = (
    digit: "1" | "2",
    format: "raw-binary" | "intel-hex-program" | "elf",
    variant?: ArchitectureVariant,
  ) => {
    const address = "0x1000";
    const target: EvidenceSubjectTarget = {
      path: "/tmp/firmware.bin",
      sha256: digit.repeat(64),
      format,
      architecture: "arm",
      selection:
        format === "elf"
          ? null
          : format === "intel-hex-program"
            ? {
                kind: "addressed-program",
                version: 1,
                architecture_variant: variant ?? "armv7-m",
                vector_table_address: "0x800",
              }
            : {
                kind: "entry-point",
                entry_point: address,
                ...(variant === undefined
                  ? {}
                  : {
                      raw_load: {
                        version: 1,
                        base_address: address,
                        architecture_variant: variant,
                        entries: [
                          {
                            address,
                            role: "entry",
                            basis: "caller",
                            isa_mode: "thumb",
                          },
                        ],
                      },
                    }),
              },
    };
    const reissue = (source: ReturnType<typeof nativeMatchingInventory>) =>
      createEvidence(target, nativeMatchingProvider, {
        operation: source.operation,
        parameters: source.parameters,
        result: source.normalized_result,
      });
    return {
      inventory: reissue(
        unqualifiedInventory(digit, [{ address, value: "entry" }]),
      ),
      facts: nativeMatchingDetails(digit, address, "7047a0e3").map(reissue),
    };
  };
  const arm = side("1", "raw-binary");
  const other = side("2", "raw-binary");
  const thumb = side("2", "raw-binary", "armv7-m");
  const hex = side("1", "intel-hex-program", "armv7-m");
  const labels = await compare({ left: arm.inventory, right: other.inventory });
  expect(labels.report.summary.matched).toBe(0);
  const withBody = (left: typeof arm, right: typeof arm) =>
    compare({
      left: left.inventory,
      right: right.inventory,
      left_observations: left.facts,
      right_observations: right.facts,
    });
  expect((await withBody(arm, other)).report.matches[0]?.basis).toBe(
    "identical-bytes",
  );
  expect((await withBody(arm, thumb)).report.summary.matched).toBe(0);
  const elf = side("1", "elf");
  for (const dump of [other, thumb]) {
    const { report } = await withBody(elf, dump);
    expect(report.summary).toMatchObject({ matched: 0, unresolved: 1 });
    expect(report.matches[0]).toMatchObject({
      basis: null,
      left: [{ address: "0x1000" }],
      right: [{ address: "0x1000" }],
    });
  }
  for (const compatible of [thumb, side("2", "intel-hex-program", "armv7-m")]) {
    const { report } = await withBody(hex, compatible);
    expect(report.matches[0]).toMatchObject({
      state: "matched",
      basis: "identical-bytes",
    });
  }
  for (const incompatible of [
    other,
    side("2", "raw-binary", "armv6-m"),
    side("2", "intel-hex-program", "armv6-m"),
  ]) {
    const { report } = await withBody(hex, incompatible);
    expect(report.summary).toEqual({
      matched: 0,
      unresolved: 0,
      only_left: 1,
      only_right: 1,
    });
  }
  const unknownMode = await withBody(hex, side("2", "elf"));
  expect(unknownMode.report.summary).toMatchObject({
    matched: 0,
    unresolved: 1,
  });
});
