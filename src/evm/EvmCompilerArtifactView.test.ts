import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { evmInterfaceFixture } from "../../tests/fixtures/evm/interface.js";
import {
  evmInterfaceSchema,
  inspectEvmInterfaceInputSchema,
  type EvmInterface,
} from "../domain/evm/evmInterface.js";
import { selectSolcArtifact } from "../domain/evm/solcArtifactSelection.js";
import { projectAnalysisView } from "../domain/analysisView/analysisView.js";
import type { AnalysisViewParent } from "../domain/analysisView/analysisViewParent.js";

const compilerParent = (
  object?: string,
  extras: { bytecode?: Record<string, unknown>; errors?: unknown[] } = {},
): AnalysisViewParent => {
  const selection = {
    source_unit: "a.sol",
    contract_name: "C",
    bytecode_kind: "creation" as const,
  };
  const carrier = new TextEncoder().encode(
    JSON.stringify({
      contracts: {
        "a.sol": {
          C: {
            evm: {
              bytecode: {
                ...extras.bytecode,
                ...(object === undefined ? {} : { object }),
              },
            },
            metadata: JSON.stringify({
              compiler: { version: "0.8.30" },
              settings: { optimizer: { enabled: true } },
            }),
          },
        },
      },
      errors: extras.errors ?? [
        { severity: "error", message: "Recorded compiler diagnostic" },
      ],
    }),
  );
  const selected = selectSolcArtifact(carrier, selection);
  if (!selected.ok) throw selected.error;
  const decodedHex =
    selected.value.bytes === null
      ? null
      : Buffer.from(selected.value.bytes).toString("hex");
  const report: EvmInterface = {
    ...evmInterfaceFixture(),
    artifact: {
      ...evmInterfaceFixture().artifact,
      encoding: "solc-json" as const,
      bytes: carrier.byteLength,
      sha256: createHash("sha256").update(carrier).digest("hex"),
    },
    bytecode: {
      ...evmInterfaceFixture().bytecode,
      kind: "creation" as const,
      hex: decodedHex,
      sha256:
        decodedHex === null
          ? null
          : createHash("sha256")
              .update(Buffer.from(decodedHex, "hex"))
              .digest("hex"),
      bytes: selected.value.byteLength,
    },
    compiler_artifact: selected.value.artifact,
    inference_status:
      selected.value.bytes === null ? "unavailable" : "examined",
  };
  return {
    evidenceId: "ev_" + "b".repeat(64),
    predicateType: "rea.analysis",
    operation: "inspect_evm_interface",
    parameters: {
      path: report.artifact.path,
      encoding: "solc-json",
      compiler_selection: selection,
    },
    normalizedResult: report,
    subject: {
      name: "compiler output",
      local_path: report.artifact.path,
      identity: {
        kind: "file",
        format: "file",
        architecture: null,
        sha256: report.artifact.sha256,
        selection: null,
      },
    },
    limitations: report.limitations,
  };
};

it("bounds summary diagnostics to an errors-first preview with exact totals", () => {
  const errors = [
    ...Array.from({ length: 40 }, () => ({ severity: "warning" })),
    { severity: "error", message: "late failure" },
    ...Array.from({ length: 40 }, () => ({})),
  ];
  const result = projectAnalysisView(compilerParent("6001", { errors }), {
    kind: "summary",
  });
  if (!result.ok) throw result.error;
  const { diagnostics } = (
    result.value as {
      summary: {
        compiler_artifact: {
          diagnostics: {
            total: number;
            error_count: number;
            preview: { json_pointer: string }[];
            preview_omitted: number;
          };
        };
      };
    }
  ).summary.compiler_artifact;
  expect(diagnostics).toMatchObject({
    total: 81,
    error_count: 1,
    preview_omitted: 65,
  });
  expect(diagnostics.preview).toHaveLength(16);
  expect(diagnostics.preview[0]?.json_pointer).toBe("/errors/40");
});

it("bounds summary placeholder rows to a counted preview", () => {
  const placeholder = "__$" + "a".repeat(34) + "$__";
  const result = projectAnalysisView(compilerParent(placeholder.repeat(20)), {
    kind: "summary",
  });
  if (!result.ok) throw result.error;
  const { placeholders } = (
    result.value as {
      summary: {
        compiler_artifact: {
          placeholders: {
            total: number;
            preview: unknown[];
            preview_omitted: number;
          };
        };
      };
    }
  ).summary.compiler_artifact;
  expect(placeholders).toMatchObject({ total: 20, preview_omitted: 4 });
  expect(placeholders.preview).toHaveLength(16);
});

it.each([
  undefined,
  "__$" + "a".repeat(34) + "$__",
  `__雪.sol:L${"_".repeat(27)}__`,
])(
  "retains compiler diagnostics and unknown inference coverage for object %s",
  (object) => {
    const parent = compilerParent(object);
    const result = projectAnalysisView(parent, { kind: "summary" });
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      coverage: {
        status: "unknown",
        examined: 0,
        total: null,
        exhausted: null,
      },
      summary: {
        inference_status: "unavailable",
        bytecode: { kind: "creation", sha256: null },
        compiler_artifact: {
          selection: {
            source_unit: "a.sol",
            contract_name: "C",
            bytecode_kind: "creation",
          },
          object_code_units: object?.length ?? null,
          metadata: {
            compiler_version: "0.8.30",
            parse_status: "valid",
            raw_code_units: expect.any(Number),
            settings_code_units: expect.any(Number),
          },
          diagnostics: {
            total: 1,
            error_count: 1,
            preview: [
              {
                severity: "error",
                json_pointer: "/errors/0",
                source_range: expect.anything(),
              },
            ],
            preview_omitted: 0,
          },
        },
      },
    });
    const summary =
      "summary" in result.value
        ? (result.value.summary as {
            compiler_artifact: Record<string, unknown>;
          })
        : undefined;
    expect(summary?.compiler_artifact).not.toHaveProperty("object");
    expect(summary?.compiler_artifact.metadata).not.toHaveProperty("raw");
    expect(summary?.compiler_artifact.metadata).not.toHaveProperty(
      "settings_json",
    );
    expect(
      (parent.normalizedResult as EvmInterface).compiler_artifact?.object,
    ).toBe(object ?? null);
    expect(
      (parent.normalizedResult as EvmInterface).compiler_artifact?.metadata.raw,
    ).toContain("0.8.30");
    expect(result.value.unknowns.join(" ")).not.toContain("bytecode kind");
    const functions = projectAnalysisView(parent, {
      kind: "evm",
      facet: "functions",
      offset: 0,
      limit: 1,
    });
    if (!functions.ok) throw functions.error;
    expect(functions.value).toMatchObject({
      item: [],
      coverage: { status: "unknown", total: null, exhausted: null },
    });
  },
);

it("rejects unavailable decoded hex without returning an empty text page", () => {
  const result = projectAnalysisView(compilerParent(), {
    kind: "evm",
    facet: "bytecode_hex",
    offset: 0,
    limit: 64,
  });
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected unavailable bytecode failure");
  expect(result.error).toMatchObject({
    _tag: "AnalysisInputError",
    issues: [
      {
        path: ["view", "facet"],
        message: expect.stringContaining("unavailable"),
      },
    ],
  });
});

it.each([undefined, {}])(
  "keeps historical hex views with missing parameters complete within returned candidates and kind unknown: %j",
  (parameters) => {
    const result = projectAnalysisView(
      {
        ...compilerParent(),
        normalizedResult: evmInterfaceFixture(),
        subject: {
          name: "historical hex",
          local_path: evmInterfaceFixture().artifact.path,
          identity: {
            kind: "file",
            format: "file",
            architecture: null,
            sha256: evmInterfaceFixture().artifact.sha256,
            selection: null,
          },
        },
        parameters,
      },
      { kind: "summary" },
    );
    if (!result.ok) throw result.error;
    expect(result.value).toMatchObject({
      coverage: { status: "complete-within-view", total: 0, exhausted: true },
      summary: { bytecode: { kind: "unknown" } },
    });
    expect(result.value.unknowns.join(" ")).toContain("bytecode kind");
  },
);

it.each([
  "path",
  "encoding",
  "source_unit",
  "contract_name",
  "bytecode_kind",
] as const)(
  "rejects compiler views whose recorded %s contradicts the selected report",
  (field) => {
    const parent = compilerParent("6001");
    const parameters = inspectEvmInterfaceInputSchema.parse(parent.parameters);
    if (parameters.compiler_selection === undefined)
      throw new Error("Compiler selection missing");
    if (field === "path") parameters.path = "/other/carrier.json";
    else if (field === "encoding") parameters.encoding = "hex";
    else if (field === "bytecode_kind")
      parameters.compiler_selection.bytecode_kind = "deployed";
    else parameters.compiler_selection[field] = "Other";
    for (const view of [
      { kind: "summary" },
      { kind: "evm", facet: "functions", offset: 0, limit: 1 },
    ] as const) {
      const result = projectAnalysisView({ ...parent, parameters }, view);
      expect(result).toMatchObject({
        ok: false,
        error: { _tag: "AnalysisInputError" },
      });
    }
  },
);

it.each([undefined, { path: "/artifacts/source-owned.hex" }])(
  "rejects compiler summaries without a recorded exact selection: %j",
  (parameters) => {
    expect(
      projectAnalysisView(
        { ...compilerParent("6001"), parameters },
        { kind: "summary" },
      ).ok,
    ).toBe(false);
  },
);

const HASH = `__$${"a".repeat(34)}$__`;
const LINKED = {
  bytecode: {
    linkReferences: {
      "lib.sol": {
        L: [
          { start: 0, length: 1 },
          { start: 0, length: 1 },
        ],
      },
    },
    immutableReferences: {
      "0": [
        { start: 0, length: 1 },
        { start: 0, length: 1 },
      ],
    },
  },
  errors: [{ severity: "warning" }, { severity: "warning" }],
};
type CompilerArtifact = NonNullable<EvmInterface["compiler_artifact"]>;
interface Contradiction {
  readonly name: string;
  readonly object?: string | null;
  readonly extras?: Parameters<typeof compilerParent>[1];
  readonly change: (compiler: CompilerArtifact, report: EvmInterface) => void;
  readonly messages: readonly string[];
}
const linked = { object: "60006000f3", extras: LINKED };
const METADATA_FACTS =
  "Compiler metadata facts must match the retained source.";
const METADATA_STATUS =
  "Compiler metadata status requires retained source and consistent parsed fact availability.";
const OVERLAP = "Bytecode object and reference source ranges overlap";
const DIAGNOSTIC_FACTS =
  "Diagnostic facts and coordinates must match the retained JSON value";
const BYTE_IDENTITY =
  "Compiler selection, byte identity and inference availability are inconsistent.";
const OUTSIDE = "Reference source range is outside selected bytecode";
const STRADDLES =
  "Compiler diagnostics region overlaps or straddles selected contract";
const LINK_IDENTITY = {
  source_unit: "lib.sol",
  library_name: "L",
  immutable_id: null,
};
const IMMUTABLE_IDENTITY = {
  source_unit: null,
  library_name: null,
  immutable_id: "1",
};
const moveBefore = (range: { start: number; end: number }, end: number) => {
  range.start += end - range.end;
  range.end = end;
};

it.each<Contradiction>([
  {
    name: "other bytes of the same length",
    change: (_compiler, { bytecode }) => {
      bytecode.hex = "6002";
      bytecode.sha256 = createHash("sha256")
        .update(Buffer.from("6002", "hex"))
        .digest("hex");
    },
    messages: [BYTE_IDENTITY],
  },
  {
    name: "another digest",
    change: (_compiler, { bytecode }) =>
      void (bytecode.sha256 = "c".repeat(64)),
    messages: [BYTE_IDENTITY],
  },
  {
    name: "hex marked as a placeholder",
    object: HASH,
    change: (compiler) => {
      compiler.object = "a".repeat(40);
      compiler.placeholders[0]!.value = "a".repeat(40);
    },
    messages: ["Placeholder span differs from compiler object"],
  },
  {
    name: "a placeholder without an object",
    object: null,
    change: (compiler) =>
      void compiler.placeholders.push({ start: 0, length: 20, value: HASH }),
    messages: ["Placeholder presence differs from compiler object status"],
  },
  ...[null, HASH].map((object) => ({
    name: `terminal metadata without decoded bytes (${object ?? "no object"})`,
    object,
    change: (_compiler: CompilerArtifact, { bytecode }: EvmInterface) =>
      void (bytecode.metadata = {
        profile: "terminal-cbor-scalars-v1",
        status: "unavailable",
        bytecode_offset: null,
        cbor_bytes: null,
        entries: [],
        compiler_version: null,
        diagnostic: "No plausible terminal CBOR map was identified.",
      }),
    messages: [BYTE_IDENTITY],
  })),
  ...(
    [
      ["a wrong version", { compiler_version: "0.0.0" }, [METADATA_FACTS]],
      ["wrong settings", { settings_json: "{}" }, [METADATA_FACTS]],
      ["malformed source", { raw: "not JSON" }, [METADATA_FACTS]],
      [
        "a repeated compiler key",
        { raw: '{"compiler":{},"compiler":{"version":"0.8.30"}}' },
        [METADATA_FACTS],
      ],
      ["no source text", { raw: null }, [METADATA_FACTS, METADATA_STATUS]],
      ["no source range", { source_range: null }, [METADATA_STATUS]],
      [
        "a source it calls absent",
        { parse_status: "absent" },
        [METADATA_FACTS, METADATA_STATUS],
      ],
      [
        "a version it calls malformed",
        { parse_status: "malformed", settings_json: null },
        [METADATA_FACTS, METADATA_STATUS],
      ],
      [
        "settings it calls limited",
        { parse_status: "resource-limited", compiler_version: null },
        [METADATA_FACTS, METADATA_STATUS],
      ],
      [
        "valid source it calls malformed",
        {
          parse_status: "malformed",
          compiler_version: null,
          settings_json: null,
        },
        [METADATA_FACTS],
      ],
      [
        "valid source it calls limited",
        {
          parse_status: "resource-limited",
          compiler_version: null,
          settings_json: null,
        },
        [METADATA_FACTS],
      ],
    ] as const
  ).map(([name, metadata, messages]) => ({
    name: `metadata with ${name}`,
    change: (compiler: CompilerArtifact) =>
      void Object.assign(compiler.metadata, metadata),
    messages,
  })),
  {
    name: "a carrier smaller than its ranges",
    change: (_compiler, { artifact }) => void (artifact.bytes = 1),
    messages: ["Compiler source coordinates exceed the retained carrier size"],
  },
  {
    name: "a short object range",
    change: ({ object_range: range }) => void (range!.end = range!.start + 1),
    messages: ["Object range cannot contain the retained JSON string"],
  },
  {
    name: "a short metadata range",
    change: ({ metadata: { source_range: range } }) =>
      void (range!.end = range!.start + 1),
    messages: ["Metadata range cannot contain the retained source token"],
  },
  {
    name: "bytecode over its contract",
    change: (compiler) =>
      void (compiler.bytecode_range = { ...compiler.contract_range }),
    messages: [
      "Bytecode range is outside selected contract",
      "Sibling metadata and bytecode source ranges overlap",
    ],
  },
  {
    name: "another diagnostic severity",
    change: ({ diagnostics }) => void (diagnostics![0]!.severity = "warning"),
    messages: [DIAGNOSTIC_FACTS],
  },
  {
    name: "another diagnostic pointer",
    change: ({ diagnostics }) =>
      void (diagnostics![0]!.json_pointer = "/errors/99"),
    messages: [DIAGNOSTIC_FACTS],
  },
  {
    name: "an empty diagnostic range",
    change: ({ diagnostics }) => {
      const range = diagnostics![0]!.source_range;
      range.end = range.start;
    },
    messages: [DIAGNOSTIC_FACTS],
  },
  {
    name: "a diagnostic past the carrier",
    change: ({ diagnostics }, { artifact }) => {
      const range = diagnostics![0]!.source_range;
      range.start += artifact.bytes;
      range.end += artifact.bytes;
    },
    messages: ["Compiler source coordinates exceed the retained carrier size"],
  },
  {
    name: "a link reference with an immutable identity",
    ...linked,
    change: ({ link_references: links }) =>
      void Object.assign(links![0]!, IMMUTABLE_IDENTITY),
    messages: ["Link reference requires source/library identity only"],
  },
  {
    name: "an immutable reference with a library identity",
    ...linked,
    change: ({ immutable_references: immutables }) =>
      void Object.assign(immutables![0]!, LINK_IDENTITY),
    messages: ["Immutable reference requires immutable identity only"],
  },
  {
    name: "link references without a bytecode node",
    object: null,
    change: (compiler) => {
      compiler.bytecode_range = null;
      compiler.link_references = [];
    },
    messages: ["Reference facet requires a selected bytecode node"],
  },
  {
    name: "immutable references without a bytecode node",
    object: null,
    change: (compiler) => {
      compiler.bytecode_range = null;
      compiler.immutable_references = [];
    },
    messages: ["Reference facet requires a selected bytecode node"],
  },
  {
    name: "a link reference outside its bytecode",
    ...linked,
    change: ({ link_references: links, bytecode_range: bytecode }) =>
      void moveBefore(links![0]!.source_range, bytecode!.start),
    messages: [OUTSIDE],
  },
  {
    name: "an immutable reference outside its bytecode",
    ...linked,
    change: ({ immutable_references: immutables, bytecode_range: bytecode }) =>
      void moveBefore(immutables![0]!.source_range, bytecode!.start),
    messages: [OUTSIDE],
  },
  {
    name: "overlapping link references",
    ...linked,
    change: ({ link_references: links }) => {
      const { start, end, unit } = links![0]!.source_range;
      links![1]!.source_range = { start: start + 1, end: end + 1, unit };
    },
    messages: [OVERLAP],
  },
  {
    name: "overlapping immutable references",
    ...linked,
    change: ({ immutable_references: immutables }) =>
      void (immutables![1]!.source_range = { ...immutables![0]!.source_range }),
    messages: [OVERLAP],
  },
  {
    name: "a link and an immutable reference at one place",
    ...linked,
    change: (compiler) =>
      void (compiler.immutable_references![0]!.source_range = {
        ...compiler.link_references![0]!.source_range,
      }),
    messages: [OVERLAP],
  },
  {
    name: "an object over a reference",
    ...linked,
    change: (compiler) => {
      compiler.object_range!.start =
        compiler.link_references![0]!.source_range.start;
    },
    messages: [OVERLAP],
  },
  {
    name: "overlapping diagnostics",
    ...linked,
    change: ({ diagnostics }) =>
      void (diagnostics![1]!.source_range = {
        ...diagnostics![0]!.source_range,
      }),
    messages: ["Diagnostic source ranges overlap or contradict pointer order"],
  },
  {
    name: "a diagnostic over its contract",
    ...linked,
    change: ({ diagnostics, contract_range: { start } }) => {
      const range = diagnostics![0]!.source_range;
      diagnostics![0]!.source_range = {
        ...range,
        start,
        end: start + range.end - range.start,
      };
    },
    messages: [STRADDLES],
  },
  {
    name: "diagnostics out of source order",
    object: null,
    extras: { errors: [{ severity: "warning" }, { severity: "error" }] },
    change: ({ diagnostics }) => {
      diagnostics!.reverse();
      for (const [index, diagnostic] of diagnostics!.entries())
        diagnostic.json_pointer = `/errors/${String(index)}`;
    },
    messages: ["Diagnostic source ranges overlap or contradict pointer order"],
  },
  {
    name: "diagnostics around the contract",
    object: null,
    extras: { errors: [{}, {}] },
    change: ({ diagnostics }) =>
      void (diagnostics![0]!.source_range = {
        start: 0,
        end: 2,
        unit: "utf16-code-unit",
      }),
    messages: [STRADDLES],
  },
])("rejects $name", ({ object = "6001", extras, change, messages }) => {
  const parent = compilerParent(object ?? undefined, extras);
  const report = parent.normalizedResult as EvmInterface;
  expect(projectAnalysisView(parent, { kind: "summary" }).ok).toBe(true);
  change(report.compiler_artifact!, report);
  expect(
    evmInterfaceSchema
      .safeParse(report)
      .error?.issues.map(({ message }) => message),
  ).toEqual(messages);
  expect(projectAnalysisView(parent, { kind: "summary" }).ok).toBe(false);
});

it("counts oversized carrier text in a summary instead of repeating it", () => {
  const long = "s".repeat(300);
  const errors = [{ severity: long }, { severity: "warning" }];
  const parent = compilerParent("6001", {
    errors,
    bytecode: { linkReferences: { [long]: { L: [{ start: 0, length: 1 }] } } },
  });
  const result = projectAnalysisView(parent, { kind: "summary" });
  if (!result.ok) throw result.error;
  expect(JSON.stringify(result.value)).not.toContain(long);
  expect(result.value).toMatchObject({
    summary: {
      compiler_artifact: {
        diagnostics: {
          preview: [
            { severity: { omitted_code_units: 300 } },
            { severity: "warning" },
          ],
        },
        link_references: {
          preview: [
            { source_unit: { omitted_code_units: 300 }, library_name: "L" },
          ],
        },
        metadata: { compiler_version: "0.8.30" },
      },
    },
  });
});
