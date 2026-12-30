import { expect, it } from "vitest";
import { FUNCTION_COMPARISON_EXAMPLE } from "../contracts/functionComparisonExample.js";
import { createAnalysisProfile } from "./analysisProfile.js";
import { createEvidence } from "./evidence.js";
import { compareFunctions } from "./functionComparison.js";
import {
  functionProcedureFixture as procedure,
  functionSnapshotFixture,
} from "./functionDossierEvidence.fixture.js";
import { createFunctionCoordinateContext } from "./native/functionCoordinateContext.js";
import { functionDossierSchema } from "./native/functionDossier.js";

const example = FUNCTION_COMPARISON_EXAMPLE.left;
const dossier = functionDossierSchema.parse(example.normalized_result);
const provider = { ...example.provider, version: "1" };
const mapping = {
  loader: "auto-from-header",
  language_id: "auto-from-header",
  compiler_spec_id: "auto-default",
  load_segment: null,
  address_coordinates: null,
  entry_point: null,
};
const commit = (parameters: Parameters<typeof createAnalysisProfile>[1]) =>
  createAnalysisProfile(provider, parameters);
const mapped = (
  ...context: Parameters<typeof createFunctionCoordinateContext>
) =>
  commit({
    function_coordinate_context: createFunctionCoordinateContext(...context),
  });
const committed = {
  architecture: "arm64",
  ...mapping,
  function_coordinate_context: createFunctionCoordinateContext(mapping),
};
const profile = commit(committed);

type Reference = (typeof dossier.outgoing_references)[number];
type Procedure = Reference["target_procedure"];
type Kind = "call" | "data" | "unknown";
type Status = "unchanged" | "changed" | "unknown";

const unlabeled = (address: string, name: string) => ({
  ...procedure(address, name),
  symbol: null,
});
const withOrigin = (
  address: string,
  name: string,
  source: "default" | "imported" | "user_defined",
) => {
  const value = procedure(address, name);
  return { ...value, symbol: { ...value.symbol, source } };
};
const helper = (address: string) => procedure(address, "helper");

const edge = (
  source: string,
  target: string,
  callee: Procedure = helper(target),
  kind: Kind = "call",
): Reference => ({
  source_address: source,
  target_address: target,
  source_procedure: procedure(source, "main"),
  target_procedure: callee,
  kind:
    kind === "unknown"
      ? { available: false, reason: "Reference kind was not exposed." }
      : {
          available: true,
          provenance: "controlled-reference-fact",
          type: kind === "call" ? "UNCONDITIONAL_CALL" : "READ",
          flow: kind === "call",
          call: kind === "call",
          jump: false,
          data: kind === "data",
          read: kind === "data",
          write: false,
          indirect: false,
          computed: false,
          conditional: false,
          terminal: false,
          primary: true,
          operand_index: 0,
          external: false,
        },
});

const calledBy = (
  source: string,
  caller: Procedure,
  target: NonNullable<Procedure>,
) => ({
  ...edge(source, target.address, target),
  source_procedure: caller,
});

interface Side {
  readonly digest?: string;
  readonly entry?: Partial<typeof dossier.procedure>;
  readonly outgoing?: readonly Reference[];
  readonly incoming?: readonly Reference[];
  readonly callers?: readonly (typeof dossier.callers)[number][];
  readonly callees?: readonly (typeof dossier.callees)[number][];
  readonly architecture?: "x86_64" | null;
  readonly format?: "mach-o-universal";
  readonly profile?: typeof profile | null;
}

const snapshot = (side: Side) =>
  functionSnapshotFixture(
    createEvidence(
      {
        path: "/fixture/function-identity",
        sha256: (side.digest ?? "a").repeat(64),
        format: side.format ?? "mach-o",
        ...(side.architecture === null
          ? {}
          : { architecture: side.architecture ?? "arm64" }),
      },
      provider,
      {
        operation: "analyze_function",
        ...(side.profile === null
          ? {}
          : { analysisProfile: side.profile ?? profile }),
        parameters: example.parameters,
        result: {
          ...dossier,
          procedure: { ...dossier.procedure, ...side.entry },
          callees: [...(side.callees ?? [])],
          callers: [...(side.callers ?? [])],
          incoming_references: [...(side.incoming ?? [])],
          outgoing_references: [...(side.outgoing ?? [])],
        },
        confidence: "derived",
        authority: "shipped-artifact",
        relationshipCoverage: {
          status: "complete",
          discovery: {
            callers: { status: "complete" },
            callees: { status: "complete" },
          },
        },
      },
    ),
  );

const compare = (left: Side, right: Side) =>
  compareFunctions(snapshot(left), snapshot(right));

const dimension = (
  result: ReturnType<typeof compare>,
  name: "calls" | "references" | "identity",
) => result.dimensions.find((value) => value.dimension === name);

const at2000 = { address: "0x2000" };
const rebuilt = (...outgoing: readonly Reference[]): Side => ({
  digest: "b",
  entry: at2000,
  outgoing,
});
const original = (...outgoing: readonly Reference[]): Side => ({ outgoing });
const target = (address: string) =>
  original({ ...edge("0x1000", "0x1010", null), target_address: address });
const named = original(edge("0x1000", "0x1010"));
const unnamedElsewhere = rebuilt(edge("0x2000", "0x2020", null));
const generated = (base: string, address: string, name: string) =>
  edge(base, address, unlabeled(address, name));

it.each<[string, Side, Side, Status]>([
  [
    "a relocated named target",
    named,
    rebuilt(edge("0x2000", "0x2020")),
    "unchanged",
  ],
  ["a name only the left build has", named, unnamedElsewhere, "unknown"],
  ["a name only the right build has", unnamedElsewhere, named, "unknown"],
  [
    "a lost name at the same address",
    named,
    original(edge("0x1000", "0x1010", null)),
    "unchanged",
  ],
  [
    "an unnamed target at another address",
    named,
    original(edge("0x1000", "0x1020", null)),
    "changed",
  ],
  [
    "a reversed edge",
    named,
    {
      digest: "b",
      entry: at2000,
      incoming: [
        calledBy("0x2020", helper("0x2020"), procedure("0x2000", "main")),
      ],
    },
    "changed",
  ],
  ...(
    [
      ["sub_1010", "fcn.2020"],
      ["fcn.1010", "FUN_2020"],
      ["FUN_1010", "sub_2020"],
    ] as const
  ).flatMap(([name, other]): [string, Side, Side, Status][] => [
    [
      `the generated name ${name} in both builds`,
      original(generated("0x1000", "0x1010", name)),
      rebuilt(generated("0x2000", "0x2020", name)),
      "unknown",
    ],
    [
      `the generated names ${name} and ${other}`,
      original(generated("0x1000", "0x1010", name)),
      rebuilt(generated("0x2000", "0x2020", other)),
      "unknown",
    ],
  ]),
  [
    "different generated names at one address",
    original(edge("0x1000", "0x1010", procedure("0x1010", "sub_1010"))),
    original(edge("0x1000", "0x1010", procedure("0x1010", "FUN_1010"))),
    "unchanged",
  ],
  [
    "two targets sharing a name",
    original(edge("0x1000", "0x1010"), edge("0x1000", "0x1020")),
    rebuilt(edge("0x2000", "0x2010"), edge("0x2000", "0x2020")),
    "unknown",
  ],
  [
    "a zero-padded address",
    target("0x1010"),
    target("0x00001010"),
    "unchanged",
  ],
  ["an uppercase prefix", target("0x1010"), target("0X001010"), "unchanged"],
  ["uppercase digits", target("0x10a"), target("0x10A"), "unchanged"],
  [
    "another address space",
    target("left:0x1010"),
    target("right:0x1010"),
    "changed",
  ],
  [
    "the case of an escape in a space name",
    target("seg%2f:0x0010"),
    target("seg%2F:0x10"),
    "unchanged",
  ],
  [
    "the case of a space name",
    target("RAM:0x10"),
    target("ram:0x10"),
    "changed",
  ],
  [
    "one unreadable address",
    target("bad coordinate"),
    target("bad coordinate"),
    "unknown",
  ],
  [
    "unreadable addresses in two builds",
    target("bad coordinate"),
    { ...target("other bad coordinate"), digest: "b" },
    "unknown",
  ],
  [
    "another kind at unreadable addresses",
    target("bad coordinate"),
    {
      digest: "b",
      outgoing: [edge("0x1000", "other bad coordinate", null, "data")],
    },
    "changed",
  ],
  [
    "another call site in the same function",
    original(calledBy("0x1004", procedure("0x1000", "main"), helper("0x1010"))),
    original(calledBy("0x1008", procedure("0x1000", "main"), helper("0x1010"))),
    "changed",
  ],
  [
    "a known kind change beside an unknown kind",
    original(
      edge("0x1000", "0x1010"),
      edge("0x1000", "0x1020", procedure("0x1020", "other"), "unknown"),
    ),
    rebuilt(
      edge("0x2000", "0x2020", procedure("0x2020", "other"), "unknown"),
      edge("0x2000", "0x2010", helper("0x2010"), "data"),
    ),
    "changed",
  ],
  [
    "a replaced target",
    named,
    rebuilt(edge("0x2000", "0x2020", procedure("0x2020", "replacement"))),
    "changed",
  ],
])("compares references across %s", (_, left, right, status) => {
  expect(dimension(compare(left, right), "references")).toMatchObject({
    status,
  });
});

it("keeps ambiguous duplicate edge kinds unknown independent of input order", () => {
  const left = [
    edge("0x1000", "0x1010"),
    edge("0x1000", "0x1010", helper("0x1010"), "unknown"),
  ];
  const right = [
    edge("0x2000", "0x2010", helper("0x2010"), "unknown"),
    edge("0x2000", "0x2010", helper("0x2010"), "data"),
  ];
  const first = dimension(
    compare(original(...left), rebuilt(...right)),
    "references",
  );
  const reversed = dimension(
    compare(original(...left.toReversed()), rebuilt(...right.toReversed())),
    "references",
  );
  expect(first).toMatchObject({ status: "unknown" });
  expect(reversed).toMatchObject({ status: "unknown" });
  expect(reversed?.limitations).toEqual(first?.limitations);
});

const calling = (address: string, name = "helper", side: Side = {}): Side => {
  const callee = procedure(address, name);
  return {
    callees: [callee],
    outgoing: [edge("0x1000", address, callee)],
    ...side,
  };
};
const slice = {
  kind: "macho-selected-image-v1" as const,
  container: "fat" as const,
  offset: 4096,
  byte_length: 256,
  cpu_type: 0x0100000c,
  cpu_subtype: 0,
  container_table_sha256: "c".repeat(64),
};
const inSlice = (selected: typeof slice): Side =>
  calling("0x1010", "helper", {
    format: "mach-o-universal",
    profile: mapped(
      { loader_arguments: ["-l", "Mach-O", "--aarch64"] },
      selected,
    ),
  });
const labeled = (address: string, callee: NonNullable<Procedure>): Side => ({
  digest: address === "0x1000" ? "a" : "b",
  entry: { address },
  callees: [callee],
  outgoing: [edge(address, callee.address, callee)],
});

it.each<[string, Side, Side, Status | { calls: Status; references: Status }]>([
  ["another target", calling("0x1010"), calling("0x1020"), "changed"],
  [
    "a renamed target",
    calling("0x1010"),
    calling("0x1010", "renamed"),
    "unchanged",
  ],
  [
    "a relocated target in another build",
    calling("0x1010"),
    calling("0x2020", "helper", { digest: "b" }),
    "unchanged",
  ],
  [
    "another architecture",
    calling("0x1010"),
    calling("0x1010", "helper", {
      architecture: "x86_64",
      profile: commit({ ...committed, architecture: "x86_64" }),
    }),
    "unknown",
  ],
  [
    "an unknown architecture",
    calling("0x1010"),
    calling("0x1010", "helper", { architecture: null }),
    "unknown",
  ],
  [
    "a rename without a recorded mapping",
    calling("0x1010"),
    calling("0x1010", "renamed", { profile: null }),
    "unknown",
  ],
  [
    "no recorded mapping",
    calling("0x1010"),
    calling("0x1010", "helper", { profile: null }),
    "unknown",
  ],
  [
    "unrelated analysis options",
    calling("0x1010"),
    calling("0x1010", "helper", {
      profile: commit({
        ...committed,
        analysis_options: {
          disabled_analyzers: ["Decompiler Switch Analysis"],
        },
      }),
    }),
    "unchanged",
  ],
  [
    "another mapping",
    calling("0x1010"),
    calling("0x1010", "helper", {
      profile: commit({
        ...committed,
        function_coordinate_context: createFunctionCoordinateContext({
          ...mapping,
          load_segment: "0x2000",
        }),
      }),
    }),
    "unknown",
  ],
  [
    "a second procedure with the target's name",
    calling("0x1010"),
    calling("0x1010", "helper", {
      digest: "b",
      incoming: [
        calledBy("0x3030", helper("0x3030"), procedure("0x1000", "main")),
      ],
    }),
    { calls: "unknown", references: "changed" },
  ],
  [
    "an empty name",
    calling("0x1010"),
    calling("0x1010", "", { digest: "b" }),
    "unknown",
  ],
  ["the same image slice", inSlice(slice), inSlice(slice), "unchanged"],
  [
    "another slice of the same architecture",
    inSlice(slice),
    inSlice({ ...slice, offset: 8192, cpu_subtype: 2 }),
    "unknown",
  ],
  [
    "imported EntryPoint labels",
    labeled("0x1000", withOrigin("0x1010", "EntryPoint", "imported")),
    labeled("0x2000", withOrigin("0x2010", "EntryPoint", "imported")),
    "unchanged",
  ],
  [
    "a provider's default EntryPoint label",
    labeled("0x1000", withOrigin("0x1010", "_main", "default")),
    labeled("0x2000", withOrigin("0x2010", "EntryPoint", "default")),
    "unknown",
  ],
  [
    "an EntryPoint label of unknown origin",
    labeled("0x1000", unlabeled("0x1010", "_main")),
    labeled("0x2000", unlabeled("0x2010", "EntryPoint")),
    "unknown",
  ],
])(
  "gives calls and references one endpoint identity across %s",
  (_, left, right, expected) => {
    const { calls, references } =
      typeof expected === "string"
        ? { calls: expected, references: expected }
        : expected;
    const result = compare(left, right);
    expect(dimension(result, "calls")).toMatchObject({ status: calls });
    expect(dimension(result, "references")).toMatchObject({
      status: references,
    });
  },
);

it("compares caller entries and keeps contradictions beside unknown endpoints", () => {
  expect(
    dimension(
      compare(
        { callers: [procedure("0x1010", "caller")] },
        { callers: [procedure("0x1020", "caller")] },
      ),
      "calls",
    ),
  ).toMatchObject({ status: "changed" });
  const mixed = (name: string) => [
    procedure("0x1010", name),
    procedure("0x1010", name),
    unlabeled("0x1020", "sub_1020"),
  ];
  expect(
    dimension(
      compare(
        { callees: mixed("known_left") },
        { digest: "b", callees: mixed("known_right") },
      ),
      "calls",
    ),
  ).toMatchObject({ status: "changed" });
});

const evaluate = { address: "0x1000", name: "evaluate" };
const renamed = { address: "0x1000", name: "renamed_evaluate" };
const universal = (offset: number): Side => ({
  format: "mach-o-universal",
  profile: mapped(mapping, { ...slice, offset }),
});

it.each<[string, Side]>([
  ["one analysis", {}],
  ["one image slice", universal(4096)],
])("matches a renamed function by entry within %s", (_, side) => {
  expect(
    compare({ entry: evaluate, ...side }, { entry: renamed, ...side })
      .function_match,
  ).toMatchObject({
    status: "matched",
    method: "same-entry",
    entry_address: "0x1000",
  });
});

it.each<[string, Side, Side?]>([
  ["a missing profile", { profile: null }],
  ["a missing coordinate commitment", { profile: commit({}) }],
  [
    "a malformed coordinate commitment",
    {
      profile: commit({
        function_coordinate_context: {
          kind: "native-function-coordinate-context-v1",
          mapping_sha256: "invalid",
          selected_image: null,
        },
      }),
    },
  ],
  [
    "another loader mapping",
    { profile: mapped({ ...mapping, entry_point: "0x2000" }) },
  ],
  ["an unknown architecture", { architecture: null }],
  ["another architecture", { architecture: "x86_64" }],
  ["another format", { format: "mach-o-universal" }],
  [
    "an unreadable entry address",
    { entry: { ...renamed, address: "unresolved-entry" } },
  ],
  ["another image slice", universal(8192), universal(4096)],
])("keeps a renamed function ambiguous with %s", (_, right, left = {}) => {
  expect(
    compare({ entry: evaluate, ...left }, { entry: renamed, ...right })
      .function_match,
  ).toMatchObject({ status: "ambiguous", method: "explicit" });
});

it("does not match functions by generated or empty names", () => {
  const generatedNames = compare(
    { entry: { ...unlabeled("0x1000", "sub_1000") } },
    { digest: "b", entry: { ...unlabeled("0x2000", "FUN_2000") } },
  );
  expect(generatedNames.function_match).toMatchObject({ status: "ambiguous" });
  expect(generatedNames.status).toBe("unknown");
  const empty = compare(
    { entry: { name: "" } },
    { digest: "b", entry: { name: "" } },
  );
  expect(empty.function_match.status).toBe("ambiguous");
  expect(dimension(empty, "identity")).toMatchObject({ status: "unknown" });
});
