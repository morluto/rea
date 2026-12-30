import { readManagedPeLayout } from "../../../../src/domain/managed/managedPeReader.js";
import {
  metadataRowOffset,
  readManagedMetadataLayout,
} from "../../../../src/domain/managed/managedMetadataLayout.js";
import {
  buildManagedNestedTypeFixture,
  buildManagedPeFixture,
  managedPeFixtureTarget,
} from "../../../../src/dotnet/ManagedPe.fixture.js";
import { createHash } from "node:crypto";
import { sha256 as hash } from "../../../support/sha256.js";

import { describe, expect, it } from "vitest";

import {
  compareManagedMembers,
  managedMemberComparisonResultSchema,
} from "../../../../src/domain/managed/managedMemberComparison.js";
import { managedMemberInspectionSchema } from "../../../../src/domain/managed/managedArtifact.js";
import { inspectManagedMembersBytes } from "../../../../src/dotnet/ManagedMemberInspector.js";

import {
  buildManagedPeFixture as buildMultiMethodFixture,
  fatMethodBody,
} from "../../../../scripts/fixtures/managed/pe.mjs";
import {
  distinctSelectedNestedOwners,
  namespaceBearingNestedTypes,
} from "../../../fixtures/managedSelectedScope.js";

describe("required managed definition names", () => {
  it.each([
    ["TypeDef", "nil", 2, 4, "Program", "0x02000001"],
    ["TypeDef", "empty", 2, 4, "Program", "0x02000001"],
    ["MethodDef", "nil", 6, 8, "Main", "0x06000001"],
    ["MethodDef", "empty", 6, 8, "Main", "0x06000001"],
    ["Field", "nil", 4, 2, "counter", "0x04000001"],
    ["Field", "empty", 4, 2, "counter", "0x04000001"],
  ] as const)(
    "keeps a %s %s name out of cross-build identity",
    (kind, encoding, table, column, name, token) => {
      const fixture = (mvidByte: number) => {
        const bytes = buildManagedPeFixture({
          mvid: Buffer.alloc(16, mvidByte),
          ...(kind === "Field" ? { ilBody: Buffer.from([0x06, 0x2a]) } : {}),
        });
        const pe = readManagedPeLayout(bytes);
        if (pe.cli === null) throw new Error("Missing CLI metadata in fixture");
        const { rva, size } = pe.cli.metadata;
        const layout = readManagedMetadataLayout(
          bytes,
          pe.rvaToOffset(rva, size, "fixture"),
          size,
        );
        const offset = metadataRowOffset(layout, table, 1) + column;
        const index =
          encoding === "nil" ? 0 : bytes.readUInt16LE(offset) + name.length;
        bytes.writeUInt16LE(index, offset);
        return {
          side: inspect(bytes, `/fixture/definition-${String(mvidByte)}.dll`),
          offset,
        };
      };
      const left = fixture(0x11);
      const right = fixture(0x22);
      for (const {
        side: { result },
        offset,
      } of [left, right]) {
        expect(result.metadata).toMatchObject({
          status: "partial",
          table_row_counts: { TypeDef: 1, MethodDef: 1, Field: 1 },
        });
        expect(result.method_rows).toEqual({ offset: 0, count: 1, total: 1 });
        expect(result.coverage.issues).toContainEqual(
          expect.objectContaining({
            code: "invalid-row",
            scope: `metadata.${kind}:${token}`,
            offset,
          }),
        );
        if (kind === "TypeDef") {
          expect(result.types).toEqual([]);
          expect(result.methods).toEqual([
            expect.objectContaining({
              name: "Main",
              declaring_type_token: token,
              declaring_type: null,
            }),
          ]);
        } else if (kind === "MethodDef") {
          expect(result.types).toEqual([
            expect.objectContaining({ full_name: "Fixture.Program" }),
          ]);
          expect(result.methods).toEqual([]);
        } else {
          expect(result.fields).toEqual([]);
          expect(result.methods).toEqual([
            expect.objectContaining({ name: "Main" }),
          ]);
        }
      }
      const comparison = compareManagedMembers(left.side, right.side);
      expect(comparison.coverage.status).toBe("partial");
      expect(comparison.methods.map(({ status }) => status)).toEqual(
        kind === "TypeDef"
          ? ["unknown", "unknown"]
          : kind === "Field"
            ? ["unchanged"]
            : [],
      );
      if (kind !== "TypeDef") {
        const named = inspect(buildManagedPeFixture(), "/fixture/named.dll");
        const comparisonWithKnown = compareManagedMembers(named, right.side);
        expect(
          kind === "Field"
            ? comparisonWithKnown.fields
            : comparisonWithKnown.methods,
        ).toEqual([expect.objectContaining({ status: "unknown" })]);
      }
    },
  );

  it("keeps valid type identity across builds when the namespace index is nil", () => {
    const left = inspect(
      buildManagedPeFixture({
        typeNamespace: "",
        mvid: Buffer.alloc(16, 0x11),
      }),
      "/fixture/global-left.dll",
    );
    const right = inspect(
      buildManagedPeFixture({
        typeNamespace: "",
        mvid: Buffer.alloc(16, 0x22),
      }),
      "/fixture/global-right.dll",
    );
    expect(left.result.types).toEqual([
      expect.objectContaining({
        name: "Program",
        namespace: "",
        full_name: "Program",
        name_sha256: expect.any(String),
      }),
    ]);
    const comparison = compareManagedMembers(left, right);
    expect(comparison.coverage.status).toBe("complete-within-inputs");
    expect(comparison.methods).toEqual([
      expect.objectContaining({ status: "unchanged" }),
    ]);
    expect(comparison.fields).toEqual([
      expect.objectContaining({
        status: "unchanged",
        match: expect.objectContaining({ basis: "field-signature" }),
      }),
    ]);
  });
});

it("selects namespace-bearing nested declarations from parsed type facts and compares the observed scope", () => {
  const bytes = namespaceBearingNestedTypes();
  const selected = inspect(bytes, "/fixture/nested-selection.dll", ["Inner"]);
  expect(selected.result.selection?.unmatched_type_names).toEqual([]);
  expect(selected.result.types.map(({ token }) => token)).toEqual([
    "0x02000004",
    "0x02000005",
  ]);
  expect(selected.result.methods).toHaveLength(2);
  expect(selected.result.fields).toHaveLength(2);
  const comparison = compareManagedMembers(selected, selected);
  expect(comparison.methods).toHaveLength(2);
  expect(comparison.fields).toHaveLength(2);
  expect(
    [...comparison.methods, ...comparison.fields].every(
      ({ match }) => match.status === "matched",
    ),
  ).toBe(true);
  expect(comparison.summary).toMatchObject({ added: 0, removed: 0 });
  expect(
    inspect(bytes, "/fixture/nested-qualified.dll", [
      "Fixture.Inner",
    ]).result.types.map(({ token }) => token),
  ).toEqual(["0x02000004"]);
  const topLevel = buildManagedNestedTypeFixture({ topLevelTypes: true });
  const topPe = readManagedPeLayout(topLevel);
  if (topPe.cli === null) throw new Error("Missing top-level fixture CLI");
  const topLayout = readManagedMetadataLayout(
    topLevel,
    topPe.rvaToOffset(
      topPe.cli.metadata.rva,
      topPe.cli.metadata.size,
      "fixture",
    ),
    topPe.cli.metadata.size,
  );
  const column = 4 + topLayout.stringIndexSize;
  topLevel.writeUInt16LE(
    topLevel.readUInt16LE(metadataRowOffset(topLayout, 2, 2) + column),
    metadataRowOffset(topLayout, 2, 4) + column,
  );
  expect(
    inspect(topLevel, "/fixture/top-level.dll", ["Inner"]).result.types,
  ).toEqual([]);
});

it("retains a large inventory of capacity diagnostics and comparison recovery guidance", () => {
  const bytes = buildManagedPeFixture({});
  const left = inspect(bytes, "/fixture/limited.dll");
  const right = inspect(bytes, "/fixture/complete.dll");
  const count = 140_000;
  left.result.coverage = {
    state: "partial",
    issues: Array.from({ length: count }, (_, offset) => ({
      code: "resource-limit",
      scope: `metadata:${offset}`,
      offset,
      detail: "Capacity reached",
    })),
  };

  const comparison = compareManagedMembers(left, right);
  const messages = comparison.limitations.filter((message) =>
    message.startsWith("The left managed member observation exceeded capacity"),
  );
  expect(comparison.coverage.status).toBe("partial");
  expect(comparison.left.resource_limits).toHaveLength(count);
  expect(messages).toHaveLength(count);
  expect(
    messages.every((message, offset) =>
      message.includes(`metadata:${offset}: Capacity reached.`),
    ),
  ).toBe(true);
  expect(comparison.limitations).toContainEqual(
    expect.stringContaining("Compare a smaller selection"),
  );
});

describe("managed comparison selected nominal membership", () => {
  it("retains known selected pairs in a partial inventory without needing display labels", () => {
    const source = inspect(
      distinctSelectedNestedOwners().left,
      "/fixture/known.dll",
      ["Fixture.Inner"],
    );
    const partial = structuredClone(source.result);
    partial.metadata.status = "partial";
    partial.coverage.state = "partial";
    partial.methods = partial.methods.map((method) => ({
      ...method,
      declaring_type: null,
    }));
    partial.fields = partial.fields.map((field) => ({
      ...field,
      declaring_type: null,
    }));
    const comparison = compareManagedMembers(source, {
      ...source,
      result: partial,
    });
    expect(comparison.coverage.status).toBe("unknown");
    expect(comparison.summary).toEqual({
      added: 0,
      removed: 0,
      unknown: 0,
      changed: 0,
      unchanged: 2,
    });
    expect(
      [...comparison.methods, ...comparison.fields].every(
        ({ match, right }) =>
          match.status === "matched" && right?.declaring_type === null,
      ),
    ).toBe(true);
  });

  it.each(["complete", "incomplete"])(
    "does not recover missing selected identity from display names with %s nesting",
    (kind) => {
      const source = inspect(
        distinctSelectedNestedOwners().left,
        "/fixture/selected.dll",
        ["Fixture.Inner"],
      );
      const unknown = structuredClone(source.result);
      unknown.types = unknown.types.map((type) => ({
        ...type,
        name_sha256: null,
      }));
      if (kind === "incomplete") unknown.nesting_read = false;
      const comparison = compareManagedMembers(source, {
        ...source,
        result: unknown,
      });
      expect(comparison.summary).toEqual({
        added: 0,
        removed: 0,
        unknown: 4,
        changed: 0,
        unchanged: 0,
      });
      expect(comparison.matching.unmatched).toBe(4);
      expect(comparison.coverage.status).toBe("unknown");
    },
  );
});

describe("managed comparison selected scope agreement", () => {
  it("distinguishes selected nested owners with identical request and display names", () => {
    const observe = (swapEnclosing: boolean) =>
      inspect(
        buildManagedNestedTypeFixture({
          swapEnclosing,
          literalTopLevelName: "OtherInner",
        }),
        `/fixture/owner-${String(swapEnclosing)}.dll`,
        ["Inner"],
      );
    const left = observe(false);
    const right = observe(true);
    expect(left.result.selection).toEqual(right.result.selection);
    expect(left.result.types.map(({ full_name }) => full_name)).toEqual([
      "Inner",
    ]);
    expect(right.result.types.map(({ full_name }) => full_name)).toEqual([
      "Inner",
    ]);
    expect(left.result.types[0]?.name_sha256).not.toBe(
      right.result.types[0]?.name_sha256,
    );
    const comparison = compareManagedMembers(left, right);
    expect(comparison.coverage.status).toBe("partial");
    expect(comparison.summary).toEqual({
      added: 0,
      removed: 0,
      unknown: 4,
      changed: 0,
      unchanged: 0,
    });
    expect(comparison.matching.unmatched).toBe(4);
    expect(comparison.limitations).toContainEqual(
      expect.stringMatching(/different declaring types.*unknown/iu),
    );
  });

  it.each(["historical identities", "partial prefix", "unavailable"])(
    "keeps selected scope agreement unknown for %s",
    (condition) => {
      const source = inspect(
        namespaceBearingNestedTypes(),
        "/fixture/scope.dll",
        ["Inner"],
      );
      const limited = structuredClone(source.result);
      if (condition === "historical identities")
        limited.types = limited.types.map((type) => ({
          ...type,
          name_sha256: null,
        }));
      else {
        limited.metadata.status =
          condition === "unavailable" ? "malformed" : "partial";
        limited.coverage.state =
          condition === "unavailable" ? "unavailable" : "partial";
        limited.types = limited.types.slice(
          0,
          condition === "unavailable" ? 0 : 1,
        );
      }
      const comparison = compareManagedMembers(source, {
        ...source,
        result: limited,
      });
      expect(comparison.coverage.status).toBe("unknown");
      expect(comparison.limitations).toContainEqual(
        expect.stringContaining(
          "Selected declaring-type scope agreement is unknown",
        ),
      );
      expect(comparison.limitations).not.toContainEqual(
        expect.stringMatching(/different declaring types/iu),
      );
    },
  );

  it("reports a whole-assembly comparison unknown when one side examined no metadata", () => {
    const source = inspect(buildManagedPeFixture(), "/fixture/whole.dll");
    const unavailable = inspect(
      buildManagedPeFixture({ corruptMetadataSignature: true }),
      "/fixture/unavailable.dll",
    );
    expect(unavailable.result.coverage).toMatchObject({
      state: "unavailable",
      issues: [expect.objectContaining({ code: "invalid-metadata-root" })],
    });
    const [issue] = unavailable.result.coverage.issues;
    if (issue === undefined)
      throw new Error("Expected the metadata diagnostic");
    const sides = [source, unavailable] as const;
    for (const [left, right] of [sides, [sides[1], sides[0]]] as const) {
      const comparison = compareManagedMembers(left, right);
      expect(comparison.coverage).toEqual({
        status: "unknown",
        left_status: left === source ? "complete" : "unavailable",
        right_status: right === source ? "complete" : "unavailable",
      });
      const side = left === source ? "right" : "left";
      expect(comparison.limitations).toContain(
        `The ${side} managed member observation is unavailable. ${issue.detail}`,
      );
      expect(comparison.limitations).not.toContain(
        "At least one managed member observation is partial.",
      );
    }
  });

  it("recognizes complete empty selected scopes despite different unmatched requests", () => {
    const bytes = buildManagedPeFixture();
    const left = inspect(bytes, "/fixture/empty-left.dll", ["Absent.Left"]);
    const right = inspect(bytes, "/fixture/empty-right.dll", ["Absent.Right"]);
    expect(left.result.types).toEqual([]);
    expect(right.result.types).toEqual([]);
    expect(left.result.selection?.unmatched_type_names).toEqual([
      "Absent.Left",
    ]);
    expect(right.result.selection?.unmatched_type_names).toEqual([
      "Absent.Right",
    ]);
    const comparison = compareManagedMembers(left, right);
    expect(comparison.coverage.status).toBe("complete-within-inputs");
    expect(comparison.limitations).toContain(
      "Both observations select no observed declaring types; requested and unmatched names remain in each source selection.",
    );
  });
});

describe("managed comparison method row coverage", () => {
  it("keeps paged omissions unknown while preserving full and equal-page controls", () => {
    const bytes = buildMultiMethodFixture({
      methods: [
        { name: "First", body: Buffer.from([0x2a]) },
        { name: "Second", body: Buffer.from([0x2a]) },
        { name: "Third", body: Buffer.from([0x2a]) },
      ],
    });
    const target = managedPeFixtureTarget(bytes);
    const observe = (offset: number, limit: number) => ({
      evidenceId: `ev_${target.sha256}`,
      result: inspectManagedMembersBytes(bytes, target, {
        methodOffset: offset,
        methodLimit: limit,
      }),
    });
    const full = observe(0, 3);
    const middle = observe(1, 1);
    expect(middle.result.method_rows).toEqual({
      offset: 1,
      count: 1,
      total: 3,
    });
    const limited = compareManagedMembers(full, middle);
    expect(limited.summary).toMatchObject({
      removed: 0,
      added: 0,
      unknown: 2,
      unchanged: 2,
    });
    expect(limited.coverage.status).toBe("partial");
    expect(compareManagedMembers(full, full).summary).toMatchObject({
      unchanged: 4,
      unknown: 0,
    });
    expect(compareManagedMembers(full, full).coverage.status).toBe(
      "complete-within-inputs",
    );
    expect(compareManagedMembers(middle, middle).coverage.status).toBe(
      "complete-within-inputs",
    );
    const overlapping = compareManagedMembers(observe(0, 2), observe(1, 2));
    expect(overlapping.summary).toMatchObject({
      added: 0,
      removed: 0,
      unchanged: 2,
      unknown: 2,
    });
    expect(compareManagedMembers(observe(0, 1), middle).summary).toMatchObject({
      added: 0,
      removed: 0,
      unknown: 2,
    });
    const selected = {
      ...middle,
      result: inspectManagedMembersBytes(bytes, target, {
        typeNames: [full.result.types[0]!.full_name],
        methodOffset: 1,
        methodLimit: 1,
      }),
    };
    expect(compareManagedMembers(full, selected).summary.removed).toBe(0);
    const { unresolved_definitions: _projection, ...historical } = full.result;
    const unscoped = {
      ...full,
      result: managedMemberInspectionSchema.parse({
        ...historical,
        method_rows: null,
      }),
    };
    expect(compareManagedMembers(unscoped, middle).summary.removed).toBe(0);
  });
});

const observeEdgeTarget = (
  options: Parameters<typeof buildManagedPeFixture>[0] = {},
) =>
  inspect(
    buildManagedPeFixture({
      targetFramework: null,
      memberRefName: "Ping",
      memberRefSignature: Buffer.from([0, 0, 1]),
      memberRefParentRaw: 25,
      ilBody: Buffer.from([0x1a, 0x28, 1, 0, 0, 0x0a, 0x2a]),
      typeReferences: [
        { namespace: "Fixture", name: "Outer" },
        { namespace: "", name: "Inner", enclosingRow: 2 },
      ],
      ...options,
    }),
    "/fixture/edges.dll",
  );

describe("managed edge nominal identity", () => {
  it("detects an enclosing TypeRef change even when display labels and tokens are equal", () => {
    const left = observeEdgeTarget();
    const right = observeEdgeTarget({
      typeReferences: [
        { namespace: "Fixture", name: "OtherOuter" },
        { namespace: "", name: "Inner", enclosingRow: 2 },
      ],
    });
    expect(left.result.call_edges[0]?.target_declaring_type).toBe(
      right.result.call_edges[0]?.target_declaring_type,
    );
    expect(compareManagedMembers(left, right).methods[0]).toMatchObject({
      status: "changed",
      dimensions: ["call-target"],
    });
    expect(compareManagedMembers(left, left).methods[0]?.status).toBe(
      "unchanged",
    );
  });

  it("compares the decoded MemberRef signature for calls and field accesses", () => {
    expect(
      compareManagedMembers(
        observeEdgeTarget(),
        observeEdgeTarget({ memberRefSignature: Buffer.from([0, 1, 1, 8]) }),
      ).methods[0],
    ).toMatchObject({ status: "changed", dimensions: ["call-target"] });
    const field = (type: number) =>
      observeEdgeTarget({
        memberRefName: "Value",
        memberRefSignature: Buffer.from([6, type]),
        ilBody: Buffer.from([0x1a, 0x7e, 1, 0, 0, 0x0a, 0x2a]),
      });
    expect(
      compareManagedMembers(field(8), field(0x0a)).methods[0],
    ).toMatchObject({ status: "changed", dimensions: ["field-target"] });
  });
});

it.each([
  ["a decoded TypeSpec owner", 1, [0x1d, 8], true],
  ["a missing row", 2, [0x1d, 8], false],
  ["a malformed TypeSpec owner", 1, [0x7f], false],
])(
  "resolves a call target through %s only when its row decodes",
  (_name, row, typeSpec, resolved) => {
    const side = observeEdgeTarget({
      memberRefParentRaw: 12,
      typeSpecSignatures: [Buffer.from(typeSpec)],
      ilBody: Buffer.from([0x1a, 0x28, row, 0, 0, 0x0a, 0x2a]),
    });
    expect(side.result.call_edges[0]).toMatchObject({
      target_identity_sha256: null,
      target_row_resolved: resolved,
    });
    expect(compareManagedMembers(side, side).methods[0]?.status).toBe(
      resolved ? "unchanged" : "unknown",
    );
  },
);

describe("managed edge instruction sites", () => {
  it("joins repeated calls by IL offset even when edge arrays are reordered", () => {
    const source = observeEdgeTarget({
      ilBody: Buffer.from([
        0x2e, 0x28, 1, 0, 0, 0x0a, 0x28, 1, 0, 0, 0x0a, 0x2a,
      ]),
    });
    expect(source.result.call_edges.map((edge) => edge.il_offset)).toEqual([
      0, 5,
    ]);
    const reordered = {
      ...source,
      result: {
        ...source.result,
        call_edges: [...source.result.call_edges].reverse(),
      },
    };
    expect(compareManagedMembers(source, reordered).methods[0]?.status).toBe(
      "unchanged",
    );
  });

  it.each(["method", "field"] as const)(
    "keeps a known %s target change beside an omitted edge",
    (kind) => {
      const opcode = kind === "method" ? 0x28 : 0x7e;
      const args = {
        ilBody: Buffer.from([
          0x2e,
          opcode,
          1,
          0,
          0,
          0x0a,
          opcode,
          1,
          0,
          0,
          0x0a,
          0x2a,
        ]),
        memberRefSignature:
          kind === "method" ? Buffer.from([0, 0, 1]) : Buffer.from([6, 8]),
      };
      const left = observeEdgeTarget(args);
      const right = observeEdgeTarget({ ...args, memberRefName: "Changed" });
      const partial = {
        ...right,
        result: {
          ...right.result,
          ...(kind === "method"
            ? { call_edges: right.result.call_edges.slice(0, 1) }
            : { field_accesses: right.result.field_accesses.slice(0, 1) }),
        },
      };
      expect(compareManagedMembers(left, partial).methods[0]).toMatchObject({
        status: "changed",
        dimensions: expect.arrayContaining([
          kind === "method" ? "call-target" : "field-target",
          "availability",
        ]),
      });
    },
  );
});

describe("managed edge identity resolution", () => {
  it("compares validated MethodSpec base identities and resolved generic arguments", () => {
    const options = {
      memberRefSignature: Buffer.from([0x10, 1, 0, 1]),
      methodSpecMethods: [3],
      methodSpecInstantiation: Buffer.from([0x0a, 1, 8]),
      ilBody: Buffer.from([0x1a, 0x28, 1, 0, 0, 0x2b, 0x2a]),
    };
    const source = observeEdgeTarget(options);
    expect(compareManagedMembers(source, source).methods[0]?.status).toBe(
      "unchanged",
    );
    const changedArgument = observeEdgeTarget({
      ...options,
      methodSpecInstantiation: Buffer.from([0x0a, 1, 0x0a]),
    });
    const changedBase = observeEdgeTarget({
      ...options,
      memberRefName: "OtherGeneric",
    });
    for (const changed of [changedArgument, changedBase])
      expect(compareManagedMembers(source, changed).methods[0]).toMatchObject({
        status: "changed",
        dimensions: ["call-target"],
      });
  });

  it("compares resolved TypeSpec rows locally and keeps cyclic scopes and unresolved edges unknown", () => {
    const cyclic = observeEdgeTarget({
      typeReferences: [
        { namespace: "Fixture", name: "Outer", enclosingRow: 3 },
        { namespace: "", name: "Inner", enclosingRow: 2 },
      ],
    });
    expect(cyclic.result.call_edges[0]?.target_row_resolved).toBe(false);
    expect(compareManagedMembers(cyclic, cyclic).methods[0]?.status).toBe(
      "unknown",
    );
    const spec = observeEdgeTarget({
      memberRefParentRaw: 12,
      typeSpecSignatures: [Buffer.from([0x15, 0x12, 9, 1, 8])],
    });
    expect(spec.result.call_edges[0]?.target_row_resolved).toBe(true);
    expect(compareManagedMembers(spec, spec).methods[0]?.status).toBe(
      "unchanged",
    );
    const source = observeEdgeTarget();
    const unresolved = {
      ...source,
      result: managedMemberInspectionSchema.parse({
        ...source.result,
        call_edges: source.result.call_edges.map((edge) => ({
          ...edge,
          il_offset: null,
          target_identity_sha256: null,
        })),
      }),
    };
    expect(compareManagedMembers(source, unresolved).methods[0]?.status).toBe(
      "unknown",
    );
  });
});

describe("managed operand-free instruction structural matching", () => {
  it("preserves operand-free opcode order when remapping renamed methods", () => {
    const observe = (
      methodName: string,
      fieldToken: number,
      swapImplicitConstants: boolean,
      path: string,
    ) => {
      const il = Buffer.from([
        0x7b,
        0,
        0,
        0,
        0,
        0x26,
        swapImplicitConstants ? 0x18 : 0x17,
        0x26,
        swapImplicitConstants ? 0x17 : 0x18,
        0x26,
        0x2a,
      ]);
      il.writeUInt32LE(fieldToken, 1);
      return inspect(
        buildManagedPeFixture({
          methodName,
          ilBody: Buffer.concat([Buffer.from([(il.length << 2) | 2]), il]),
        }),
        path,
      );
    };
    const left = observe(
      "OldMethod",
      0x04000001,
      false,
      "/tmp/implicit-order-left.dll",
    );
    const sameOrder = observe(
      "NewMethod",
      0x04000002,
      false,
      "/tmp/implicit-order-same.dll",
    );
    const swapped = observe(
      "NewMethod",
      0x04000002,
      true,
      "/tmp/implicit-order-swapped.dll",
    );

    expect(left.result.methods[0]?.body.opcode_counts).toEqual(
      swapped.result.methods[0]?.body.opcode_counts,
    );
    expect(left.result.methods[0]?.body.il_sha256).not.toBe(
      sameOrder.result.methods[0]?.body.il_sha256,
    );
    expect(left.result.methods[0]?.body.il_sha256).not.toBe(
      swapped.result.methods[0]?.body.il_sha256,
    );
    const sameOrderComparison = compareManagedMembers(left, sameOrder);
    expect(sameOrderComparison.methods).toContainEqual(
      expect.objectContaining({
        status: "changed",
        match: expect.objectContaining({
          status: "matched",
          basis: "structural-method-shape",
        }),
      }),
    );

    const swappedComparison = compareManagedMembers(left, swapped);
    expect(swappedComparison.methods.map(({ status }) => status)).toEqual([
      "removed",
      "added",
    ]);
    expect(
      swappedComparison.methods.some(
        ({ match }) => match.basis === "structural-method-shape",
      ),
    ).toBe(false);
    expect(
      left.result.methods[0]?.body.anchors.map(({ opcode }) => opcode),
    ).toEqual(["ldfld", "pop", "ldc.i4.1", "pop", "ldc.i4.2", "pop", "ret"]);
    expect(
      swapped.result.methods[0]?.body.anchors.map(({ opcode }) => opcode),
    ).toEqual(["ldfld", "pop", "ldc.i4.2", "pop", "ldc.i4.1", "pop", "ret"]);
  });
});

describe("managed reference instruction comparison", () => {
  it("does not count ldtoken MemberRefs as calls or field accesses", () => {
    const observe = (signature: readonly number[], path: string) => {
      const il = Buffer.from([0xd0, 1, 0, 0, 0x0a, 0x26, 0x2a]);
      return inspect(
        buildManagedPeFixture({
          targetFramework: null,
          memberRefName: "Counter",
          memberRefParentRaw: 8,
          ilBody: Buffer.concat([Buffer.from([(il.length << 2) | 2]), il]),
          memberRefSignature: Buffer.from(signature),
        }),
        path,
      );
    };
    const methodHandle = observe(
      [0x20, 0x01, 0x01, 0x0e],
      "/tmp/ldtoken-method-handle.dll",
    );
    const fieldHandle = observe([0x06, 0x08], "/tmp/ldtoken-field-handle.dll");

    expect(methodHandle.result.methods[0]?.body.anchors[0]).toMatchObject({
      opcode: "ldtoken",
      operand_kind: "method",
    });
    expect(fieldHandle.result.methods[0]?.body.anchors[0]).toMatchObject({
      opcode: "ldtoken",
      operand_kind: "field",
    });
    expect(methodHandle.result.call_edges).toEqual([]);
    expect(fieldHandle.result.call_edges).toEqual([]);
    expect(methodHandle.result.field_accesses).toEqual([]);
    expect(fieldHandle.result.field_accesses).toEqual([]);

    const comparison = compareManagedMembers(methodHandle, fieldHandle);
    const dimensions = comparison.methods[0]?.dimensions ?? [];
    expect(dimensions).not.toContain("call-shape");
    expect(dimensions).not.toContain("field-shape");
    expect(dimensions).not.toContain("call-target");
  });
});

it("keeps a saved CIL field target unknown when the direct Field name was empty", () => {
  const sides = [0x11, 0x22].map((mvid) =>
    inspect(
      buildManagedPeFixture({
        mvid: Buffer.alloc(16, mvid),
        ilBody: Buffer.from([0x1e, 0x7e, 1, 0, 0, 4, 0x26, 0x2a]),
      }),
      `/fixture/archived-field-access-${String(mvid)}.dll`,
    ),
  );
  const [left, right] = sides;
  if (left === undefined || right === undefined)
    throw new Error("Missing paired fixtures");
  expect(compareManagedMembers(left, right).methods[0]?.status).toBe(
    "unchanged",
  );
  const historical = (side: typeof left) => ({
    ...side,
    result: managedMemberInspectionSchema.parse({
      ...side.result,
      fields: [],
      field_accesses: side.result.field_accesses.map((edge) => ({
        ...edge,
        field_name: "",
        target_identity_sha256:
          "667a82cbf4558dd1a05383d31082a7e637cdb2f3ac572d2fbfd4b6fe472bf168",
      })),
    }),
  });
  const oldLeft = historical(left);
  const oldRight = historical(right);
  const compared = compareManagedMembers(oldLeft, oldRight);
  expect(compared.coverage.status).toBe("partial");
  expect(compared.methods).toEqual([
    expect.objectContaining({
      status: "unknown",
      limitations: expect.arrayContaining([
        expect.objectContaining({ code: "field-target-unavailable" }),
      ]),
    }),
  ]);
});

describe("managed field target comparison", () => {
  it("compares observed field targets for aligned field instructions", () => {
    const il = Buffer.from([0x7b, 1, 0, 0, 4, 0x26, 0x2a]);
    const bytes = buildManagedPeFixture({
      ilBody: Buffer.concat([Buffer.from([(il.length << 2) | 2]), il]),
    });
    const base = inspect(bytes, "/tmp/field-target-base.dll");
    const counterpart = inspect(bytes, "/tmp/field-target-counterpart.dll");
    const changedTarget = inspect(
      buildManagedPeFixture({
        fieldName: "differentField",
        ilBody: Buffer.concat([Buffer.from([(il.length << 2) | 2]), il]),
      }),
      "/tmp/field-target-changed.dll",
    );

    const comparison = compareManagedMembers(base, changedTarget);
    expect(comparison.methods[0]).toMatchObject({
      status: "changed",
      dimensions: expect.arrayContaining(["field-target"]),
    });

    const unavailableTarget = {
      ...counterpart,
      result: managedMemberInspectionSchema.parse({
        ...counterpart.result,
        field_accesses: counterpart.result.field_accesses.map((access) => ({
          ...access,
          target_identity_sha256: null,
          field_name: null,
          field_declaring_type: null,
        })),
      }),
    };
    expect(
      compareManagedMembers(base, unavailableTarget).methods[0],
    ).toMatchObject({
      status: "unknown",
      dimensions: expect.arrayContaining(["availability"]),
    });
  });
});

describe("managed exception target comparison", () => {
  it("compares resolved catch names without comparing build-local tokens", () => {
    const bytes = buildManagedPeFixture({ ilBody: Buffer.from([0x06, 0x2a]) });
    const base = inspect(bytes, "/tmp/catch-target-base.dll");
    const counterpart = inspect(bytes, "/tmp/catch-target-counterpart.dll");
    const withCatch = (
      source: typeof base,
      token: string,
      classType: string | null,
      identityResolved = true,
    ) => ({
      ...source,
      result: managedMemberInspectionSchema.parse({
        ...source.result,
        methods: source.result.methods.map((method) => ({
          ...method,
          body: {
            ...method.body,
            exception_regions: [
              {
                flags: 0,
                try_offset: 0,
                try_length: 1,
                handler_offset: 1,
                handler_length: 1,
                class_token: token,
                class_type: classType,
                class_type_name_sha256:
                  classType === null ? null : hash(Buffer.from(classType)),
                class_type_identity_resolved: identityResolved,
                filter_offset: null,
              },
            ],
          },
        })),
      }),
    });
    const sameType = compareManagedMembers(
      withCatch(base, "0x02000001", "Fixture.Error"),
      withCatch(counterpart, "0x02000002", "Fixture.Error"),
    );
    expect(sameType.methods[0]).toMatchObject({ status: "unchanged" });
    expect(sameType.methods[0]?.dimensions).not.toContain("exception-shape");
    expect(sameType.methods[0]?.dimensions).not.toContain("exception-target");

    const changedType = compareManagedMembers(
      withCatch(base, "0x02000001", "Fixture.Error"),
      withCatch(counterpart, "0x02000001", "Fixture.OtherError"),
    );
    expect(changedType.methods[0]).toMatchObject({
      status: "changed",
      dimensions: expect.arrayContaining(["exception-target"]),
    });

    const differentNamesWithUnresolvedScope = compareManagedMembers(
      withCatch(base, "0x01000001", "Fixture.Error", false),
      withCatch(counterpart, "0x01000002", "Fixture.OtherError", false),
    );
    expect(differentNamesWithUnresolvedScope.methods[0]).toMatchObject({
      status: "changed",
      dimensions: expect.arrayContaining(["exception-target", "availability"]),
    });

    const unresolved = compareManagedMembers(
      withCatch(base, "0x02000001", "Fixture.Error"),
      withCatch(counterpart, "0x01000002", "Fixture.Error", false),
    );
    expect(unresolved.methods[0]).toMatchObject({ status: "unknown" });

    const missingDisplay = compareManagedMembers(
      withCatch(base, "0x02000001", null),
      withCatch(counterpart, "0x02000002", "Fixture.Error"),
    );
    expect(missingDisplay.methods[0]).toMatchObject({ status: "unknown" });
  });

  it("keeps equal TypeRef catch names unknown when valid AssemblyRef scopes differ", () => {
    const catchMethodBody = () => {
      const header = Buffer.alloc(12);
      header.writeUInt16LE(0x300b, 0);
      header.writeUInt16LE(8, 2);
      header.writeUInt32LE(1, 4);
      const section = Buffer.alloc(16);
      section[0] = 0x01;
      section[1] = section.length;
      section.writeUInt16LE(0, 4);
      section.writeUInt16LE(0, 6);
      section[8] = 1;
      section.writeUInt16LE(0, 9);
      section[11] = 1;
      section.writeUInt32LE(0x0100_0001, 12);
      return Buffer.concat([
        header,
        Buffer.from([0x2a]),
        Buffer.alloc(3),
        section,
      ]);
    };
    const observe = (scope: number, path: string) =>
      inspect(
        buildManagedPeFixture({
          ilBody: catchMethodBody(),
          references: ["Scope.One", "Scope.Two"],
          typeRefScopeRaw: scope,
        }),
        path,
      );
    const left = observe((1 << 2) | 2, "/tmp/catch-scope-one.dll");
    const right = observe((2 << 2) | 2, "/tmp/catch-scope-two.dll");

    expect(left.result.methods[0]?.body.exception_regions[0]).toMatchObject({
      class_token: "0x01000001",
      class_type: "System.Runtime.Versioning.TargetFrameworkAttribute",
      class_type_identity_resolved: false,
    });
    expect(right.result.methods[0]?.body.exception_regions[0]).toMatchObject({
      class_type: "System.Runtime.Versioning.TargetFrameworkAttribute",
      class_type_identity_resolved: false,
    });
    expect(compareManagedMembers(left, right).methods[0]).toMatchObject({
      status: "unknown",
      dimensions: expect.arrayContaining(["availability"]),
    });
  });
});

describe("managed exception target scoped identity", () => {
  it("compares catch TypeDef nesting and assembly scope separately", () => {
    const catchBody = () => {
      const header = Buffer.alloc(12);
      header.writeUInt16LE(0x300b, 0);
      header.writeUInt16LE(8, 2);
      header.writeUInt32LE(1, 4);
      const section = Buffer.alloc(16);
      section[0] = 0x01;
      section[1] = section.length;
      section[8] = 0;
      section.writeUInt16LE(0, 9);
      section[11] = 1;
      section.writeUInt32LE(0x0200_0002, 12);
      return Buffer.concat([
        header,
        Buffer.from([0x2a]),
        Buffer.alloc(3),
        section,
      ]);
    };
    const observe = (
      path: string,
      options: Parameters<typeof buildManagedPeFixture>[0],
    ) =>
      inspect(buildManagedPeFixture({ ilBody: catchBody(), ...options }), path);
    const topLevelOuter = observe("/tmp/catch-nested-base.dll", {
      typeName: "Outer",
      typeNamespace: "Game",
      additionalEmptyTypes: 2,
      nestedTypes: [[2, 1]],
    });
    const nestedOuter = observe("/tmp/catch-nested-parent-change.dll", {
      typeName: "Outer",
      typeNamespace: "Game",
      additionalEmptyTypes: 2,
      nestedTypes: [
        [1, 3],
        [2, 1],
      ],
    });
    const otherAssembly = observe("/tmp/catch-nested-other-assembly.dll", {
      typeName: "Outer",
      typeNamespace: "Game",
      additionalEmptyTypes: 2,
      nestedTypes: [[2, 1]],
      assemblyName: "Fixture.Other",
    });
    const differentJitFlags = observe("/tmp/catch-nested-jit-flags.dll", {
      typeName: "Outer",
      typeNamespace: "Game",
      additionalEmptyTypes: 2,
      nestedTypes: [[2, 1]],
      assemblyFlags: 0x0000_4000,
    });
    const retargetableAssembly = observe("/tmp/catch-nested-retargetable.dll", {
      typeName: "Outer",
      typeNamespace: "Game",
      additionalEmptyTypes: 2,
      nestedTypes: [[2, 1]],
      assemblyFlags: 0x0000_0100,
    });
    const noAssembly = observe("/tmp/catch-nested-no-assembly.dll", {
      typeName: "Outer",
      typeNamespace: "Game",
      additionalEmptyTypes: 2,
      nestedTypes: [[2, 1]],
      assemblyRowCount: 0,
    });
    expect(differentJitFlags.result.assembly).toMatchObject({
      flags: 0x4000,
      hash_algorithm: 0x8004,
    });
    expect(retargetableAssembly.result.assembly?.flags).toBe(0x100);
    const baseRegion =
      topLevelOuter.result.methods[0]?.body.exception_regions[0];
    const nestedRegion =
      nestedOuter.result.methods[0]?.body.exception_regions[0];
    expect(baseRegion?.class_type).toBe(nestedRegion?.class_type);
    expect(baseRegion?.class_type_name_sha256).not.toBe(
      nestedRegion?.class_type_name_sha256,
    );
    expect(
      compareManagedMembers(topLevelOuter, nestedOuter).methods[0],
    ).toMatchObject({
      status: "changed",
      dimensions: expect.arrayContaining(["exception-target"]),
    });
    expect(
      compareManagedMembers(topLevelOuter, otherAssembly).methods[0],
    ).toMatchObject({
      status: "changed",
      dimensions: expect.arrayContaining(["exception-target"]),
    });
    expect(
      compareManagedMembers(topLevelOuter, differentJitFlags).methods[0],
    ).toMatchObject({ status: "unchanged" });
    expect(
      compareManagedMembers(topLevelOuter, retargetableAssembly).methods[0],
    ).toMatchObject({
      status: "changed",
      dimensions: expect.arrayContaining(["exception-target"]),
    });
    expect(
      compareManagedMembers(topLevelOuter, noAssembly).methods[0],
    ).toMatchObject({
      status: "unknown",
      dimensions: expect.arrayContaining(["availability"]),
    });
  });
});

describe("managed member structural matching", () => {
  it("keeps unequal constants from becoming a structural remap", () => {
    const observe = (
      typeName: string,
      methodName: string,
      constant: number,
      branchOffset: number,
    ) =>
      inspect(
        buildManagedPeFixture({
          typeName,
          methodName,
          ilBody: Buffer.from([
            0x1e,
            0x1f,
            constant,
            0x26,
            0x2b,
            branchOffset,
            0x00,
            0x2a,
          ]),
        }),
        `/tmp/${typeName}-${constant}.dll`,
      );
    const left = observe("OldType", "OldMethod", 5, 1);
    const differentConstant = observe("NewType", "NewMethod", 7, 1);
    const sameConstant = observe("NewType", "NewMethod", 5, 0);
    for (const [observed, constant] of [
      [left, 5],
      [differentConstant, 7],
      [sameConstant, 5],
    ] as const) {
      expect(observed.result.methods[0]?.body).toMatchObject({
        status: "present",
        normalized_il_sha256: expect.any(String),
        anchors: expect.arrayContaining([
          expect.objectContaining({
            operand_kind: "constant",
            operand: String(constant),
          }),
        ]),
      });
    }

    const different = compareManagedMembers(left, differentConstant);
    expect(different.methods.map(({ status }) => status)).toEqual([
      "removed",
      "added",
    ]);
    expect(
      different.methods.some(
        ({ match }) => match.basis === "structural-method-shape",
      ),
    ).toBe(false);

    expect(compareManagedMembers(left, sameConstant).methods).toContainEqual(
      expect.objectContaining({
        status: "changed",
        match: expect.objectContaining({
          status: "matched",
          basis: "structural-method-shape",
          confidence: "high",
        }),
      }),
    );
  });
});

describe("managed LocalVarSig comparison", () => {
  const observe = (signature: Buffer, path: string, maxStack = 8) => {
    const body = fatMethodBody(Buffer.of(0x2a), {
      maxStack,
      localVarSigToken: 0x11000001,
    });
    return inspect(
      buildManagedPeFixture({
        ilBody: body,
        standaloneSignatures: [signature],
        mvid: createHash("md5").update(path).digest(),
      }),
      path,
    );
  };

  it("retains changed validated primitive local signature bytes with identical CIL", () => {
    const left = observe(
      Buffer.from([0x07, 0x01, 0x08]),
      "/fixture/locals-int32.dll",
    );
    const right = observe(
      Buffer.from([0x07, 0x01, 0x0a]),
      "/fixture/locals-int64.dll",
    );
    expect(left.result.coverage).toMatchObject({
      state: "complete",
      issues: [],
    });
    expect(right.result.coverage).toMatchObject({
      state: "complete",
      issues: [],
    });
    expect(left.result.methods[0]?.body).toMatchObject({
      status: "present",
      local_var_sig_token: "0x11000001",
      local_var_signature: { has_context_dependent_types: false },
      il_sha256: right.result.methods[0]?.body.il_sha256,
      normalized_il_sha256: right.result.methods[0]?.body.normalized_il_sha256,
    });
    const result = managedMemberComparisonResultSchema.parse(
      compareManagedMembers(left, right),
    );
    expect(result.methods[0]).toMatchObject({
      status: "changed",
      dimensions: ["metadata"],
      match: { basis: "exact-il-signature" },
      limitations: [
        expect.objectContaining({ code: "local-signature-bytes-changed" }),
      ],
    });
  });

  it.each([
    ["named type", [0x12, 0x04]],
    ["type variable", [0x13, 0x00]],
    ["method variable", [0x1e, 0x00]],
    ["custom modifier", [0x1f, 0x04, 0x08]],
  ] as const)(
    "keeps cross-artifact %s locals unknown while retaining observed header changes",
    (_name, type) => {
      const signature = Buffer.from([0x07, 0x01, ...type]);
      const left = observe(signature, "/fixture/locals-context-left.dll");
      const right = observe(signature, "/fixture/locals-context-right.dll", 16);
      expect(left.result.methods[0]?.body).toMatchObject({
        status: "present",
        local_var_signature: { has_context_dependent_types: true },
      });
      expect(compareManagedMembers(left, right).methods[0]).toMatchObject({
        status: "changed",
        dimensions: ["metadata", "availability"],
        limitations: [
          expect.objectContaining({ code: "local-signature-unknown" }),
        ],
      });
      const sameHeader = observe(
        signature,
        "/fixture/locals-context-same-header.dll",
      );
      expect(compareManagedMembers(left, sameHeader).methods[0]).toMatchObject({
        status: "unknown",
        dimensions: ["availability"],
      });
      expect(compareManagedMembers(left, left).methods[0]).toMatchObject({
        status: "unchanged",
        dimensions: [],
      });
    },
  );

  it("preserves absent locals uncertainty across artifacts and byte identity within one artifact", () => {
    const left = observe(
      Buffer.from([0x07, 0x01, 0x08]),
      "/fixture/locals-current.dll",
    );
    const currentRight = observe(
      Buffer.from([0x07, 0x01, 0x0a]),
      "/fixture/locals-old.dll",
    );
    const absent = (side: typeof left) => ({
      ...side,
      result: managedMemberInspectionSchema.parse({
        ...side.result,
        methods: side.result.methods.map((method) => ({
          ...method,
          body: { ...method.body, local_var_signature: null },
        })),
      }),
    });
    expect(
      compareManagedMembers(left, absent(currentRight)).methods[0],
    ).toMatchObject({
      status: "unknown",
      dimensions: ["availability"],
    });
    expect(compareManagedMembers(left, absent(left)).methods[0]).toMatchObject({
      status: "unchanged",
      dimensions: [],
    });
  });
});

describe("managed member comparison", () => {
  it.each([
    { label: "initialization flag", flags: 0x3013, maxStack: 8 },
    { label: "maximum stack", flags: 0x3003, maxStack: 16 },
  ])("retains a changed $label with identical CIL", ({ flags, maxStack }) => {
    const observe = (headerFlags: number, stack: number, path: string) => {
      const body = fatMethodBody(Buffer.of(0x2a), {
        headerFlags,
        maxStack: stack,
      });
      return inspect(buildManagedPeFixture({ ilBody: body }), path);
    };
    const left = observe(0x3003, 8, "/tmp/header-left.dll");
    const right = observe(flags, maxStack, "/tmp/header-right.dll");
    expect(left.result.methods[0]?.body).toMatchObject({
      status: "present",
      init_locals: false,
      max_stack: 8,
    });
    expect(right.result.methods[0]?.body).toMatchObject({
      status: "present",
      init_locals: (flags & 0x10) !== 0,
      max_stack: maxStack,
      il_sha256: left.result.methods[0]?.body.il_sha256,
      normalized_il_sha256: left.result.methods[0]?.body.normalized_il_sha256,
    });
    const comparison = compareManagedMembers(left, right);
    expect(comparison.methods[0]).toMatchObject({
      status: "changed",
      match: { basis: "exact-il-signature", confidence: "exact" },
      dimensions: ["metadata"],
    });
    expect(comparison.summary).toMatchObject({ changed: 1, unchanged: 1 });
    expect(compareManagedMembers(left, left).methods[0]).toMatchObject({
      status: "unchanged",
      dimensions: [],
    });
  });

  it("remaps renamed methods by exact CIL while retaining field target changes", () => {
    const leftBytes = buildManagedPeFixture();
    const rightBytes = buildManagedPeFixture({
      mvid: Buffer.from("00112233445566778899aabbccddeefe", "hex"),
      typeName: "A",
      typeNamespace: "X",
      methodName: "b",
    });
    const left = inspect(leftBytes, "/tmp/left.dll");
    const right = inspect(rightBytes, "/tmp/right.dll");
    const result = compareManagedMembers(left, right);

    expect(result.algorithm.name_matching).toBe("exact-signature-fallback");
    expect(result.left.mvid).toBe("00112233-4455-6677-8899-aabbccddeeff");
    expect(result.right.mvid).toBe("33221100-5544-7766-8899-aabbccddeefe");
    expect(result.matching.exact_il_signature).toBe(1);
    expect(result.methods).toEqual([
      expect.objectContaining({
        status: "changed",
        left: expect.objectContaining({ token: "0x06000001", name: "Main" }),
        right: expect.objectContaining({ token: "0x06000001", name: "b" }),
        match: expect.objectContaining({
          status: "matched",
          basis: "exact-il-signature",
          confidence: "exact",
        }),
        dimensions: ["field-target"],
      }),
    ]);
    expect(result.limitations).toContain(
      "Methods pair within one declared type and name by exact CIL/signature, then signature, then structural shape; only then may exact CIL/signature or structural shape alone remap across declared types or names, never taking a member whose own declared type and name remain unpaired on the other side or whose declaring type is unresolved. Names alone are never a matching basis.",
    );
    expect(
      managedMemberComparisonResultSchema.safeParse({
        ...result,
        limitations: Array.from({ length: 101 }, () => "x".repeat(4_097)),
      }).success,
    ).toBe(true);
  });

  it("compares changed CIL after pairing by exact signature", () => {
    const leftBytes = buildManagedPeFixture();
    const rightBytes = buildManagedPeFixture({
      ilBody: Buffer.from([
        0x32, 0x02, 0x7b, 0x02, 0x00, 0x00, 0x04, 0x28, 0x02, 0x00, 0x00, 0x0a,
        0x2a,
      ]),
    });
    const left = inspect(leftBytes, "/tmp/left.dll");
    const right = inspect(rightBytes, "/tmp/right.dll");
    const result = compareManagedMembers(left, right);

    expect(result.matching.exact_il_signature).toBe(0);
    expect(result.matching.exact_signature).toBe(1);
    expect(right.result.call_edges[0]).toMatchObject({
      target_name: null,
      target_declaring_type: null,
    });
    expect(result.methods[0]).toMatchObject({
      status: "changed",
      match: { status: "matched", basis: "exact-signature" },
      dimensions: ["cil", "availability"],
      limitations: [
        {
          code: "call-target-unavailable",
          message: expect.stringMatching(/\S/u),
        },
        {
          code: "field-target-unavailable",
          message: expect.stringMatching(/\S/u),
        },
      ],
    });
    expect(
      managedMemberComparisonResultSchema.safeParse({
        ...result,
        methods: result.methods.map((item) => ({
          ...item,
          limitations: item.limitations.map(({ message }) => message),
        })),
      }).success,
    ).toBe(false);
  });

  it("rejects member states that disagree with their observed sides or match", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/left.dll");
    const right = inspect(buildManagedPeFixture(), "/tmp/right.dll");
    const result = compareManagedMembers(left, right);
    const method = result.methods[0];
    if (method === undefined) throw new Error("Expected a compared method");

    expect(
      managedMemberComparisonResultSchema.safeParse({
        ...result,
        methods: [{ ...method, status: "unchanged", right: null }],
      }).success,
    ).toBe(false);
    expect(
      managedMemberComparisonResultSchema.safeParse({
        ...result,
        methods: [
          {
            ...method,
            match: {
              ...method.match,
              basis: "none",
              confidence: "unknown",
            },
          },
        ],
      }).success,
    ).toBe(false);
  });
});

const switchedMethod = (
  targets: readonly [number, number],
  methodName = "Main",
): Buffer => {
  const il = Buffer.alloc(18);
  il[0] = 0x02;
  il[1] = 0x45;
  il.writeUInt32LE(2, 2);
  targets.forEach((target, index) => il.writeInt32LE(target, 6 + index * 4));
  Buffer.from([0x16, 0x2a, 0x17, 0x2a]).copy(il, 14);
  return buildManagedPeFixture({
    methodName,
    methodSignature: Buffer.from([0x00, 0x01, 0x08, 0x08]),
    ilBody: Buffer.concat([Buffer.from([(il.length << 2) | 2]), il]),
  });
};

describe("managed member comparison with equal decoded fingerprints", () => {
  it.each([
    { name: "Main", basis: "exact-signature" },
    { name: "Renamed", basis: "structural-method-shape" },
  ])("detects reordered switch targets in $name", ({ name, basis }) => {
    const observe = (
      targets: readonly [number, number],
      methodName: string,
    ) => {
      return inspect(
        switchedMethod(targets, methodName),
        `/tmp/${methodName}-${targets.join("-")}.dll`,
      );
    };
    const left = observe([0, 2], "Main");
    const right = observe([2, 0], name);
    const leftBody = left.result.methods[0]?.body;
    const rightBody = right.result.methods[0]?.body;
    expect(leftBody?.status).toBe("present");
    expect(rightBody?.status).toBe("present");
    expect(leftBody?.normalized_il_sha256).toBe(
      rightBody?.normalized_il_sha256,
    );
    expect(leftBody?.il_sha256).not.toBe(rightBody?.il_sha256);

    const result = compareManagedMembers(left, right);
    expect(result.matching.exact_il_signature).toBe(0);
    expect(result.methods[0]).toMatchObject({
      status: "changed",
      match: { status: "matched", basis },
      dimensions: ["cil"],
    });
    expect(
      compareManagedMembers(right, observe([2, 0], name)).methods[0],
    ).toMatchObject({
      status: "unchanged",
      match: {
        status: "matched",
        basis: "exact-il-signature",
        confidence: "exact",
      },
      dimensions: [],
    });
  });
});

describe("managed member comparison floating-point constants", () => {
  it.each([
    {
      opcode: "ldc.r4",
      positive: "22000000002a",
      negative: "22000000802a",
      type: 0x0c,
    },
    {
      opcode: "ldc.r8",
      positive: "2300000000000000002a",
      negative: "2300000000000000802a",
      type: 0x0d,
    },
  ])(
    "detects a change from positive to negative zero in $opcode",
    ({ opcode, positive, negative, type }) => {
      const observe = (hex: string, path: string) => {
        const il = Buffer.from(hex, "hex");
        return inspect(
          buildManagedPeFixture({
            methodSignature: Buffer.from([0x00, 0x00, type]),
            ilBody: Buffer.concat([Buffer.from([(il.length << 2) | 2]), il]),
          }),
          path,
        );
      };
      const left = observe(positive, "/tmp/positive-zero.dll");
      const right = observe(negative, "/tmp/negative-zero.dll");
      const comparison = compareManagedMembers(left, right);

      expect(comparison.methods[0]).toMatchObject({
        status: "changed",
        match: { status: "matched", basis: "exact-signature" },
        dimensions: ["cil"],
      });
      for (const [observation, operand] of [
        [left, "0"],
        [right, "-0"],
      ] as const) {
        expect(observation.result.methods[0]?.body).toMatchObject({
          status: "present",
          anchors: [
            { il_offset: 0, opcode, operand_kind: "constant", operand },
            {
              il_offset: opcode === "ldc.r4" ? 5 : 9,
              opcode: "ret",
              operand_kind: "none",
              operand: null,
            },
          ],
        });
      }
      expect(left.result.methods[0]?.body.normalized_il_sha256).not.toBe(
        right.result.methods[0]?.body.normalized_il_sha256,
      );
      const repeated = observe(negative, "/tmp/negative-zero-copy.dll");
      expect(compareManagedMembers(right, repeated).methods[0]).toMatchObject({
        status: "unchanged",
        match: { status: "matched", basis: "exact-il-signature" },
        dimensions: [],
      });
    },
  );
});

describe("managed member comparison uncertainty", () => {
  it("keeps unmatched members unknown when opposite metadata is incomplete", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/left-partial.dll");
    const right = inspect(buildManagedPeFixture(), "/tmp/right-partial.dll");
    const leftPartial = {
      ...left.result,
      fields: [],
      metadata: { ...left.result.metadata, status: "partial" as const },
      coverage: { ...left.result.coverage, state: "partial" as const },
    };
    const rightPartial = {
      ...right.result,
      methods: [],
      metadata: { ...right.result.metadata, status: "partial" as const },
      coverage: { ...right.result.coverage, state: "partial" as const },
    };
    const result = compareManagedMembers(
      { evidenceId: left.evidenceId, result: leftPartial },
      { evidenceId: right.evidenceId, result: rightPartial },
    );

    expect(result.summary).toMatchObject({
      added: 0,
      removed: 0,
      unknown: 2,
    });
    expect(result.methods[0]).toMatchObject({
      status: "unknown",
      left: { token: "0x06000001" },
      right: null,
      limitations: [
        expect.objectContaining({
          code: "unknown-within-incomplete-metadata",
          side: "right",
        }),
      ],
    });
    expect(result.fields[0]).toMatchObject({
      status: "unknown",
      left: null,
      right: { token: "0x04000001" },
      limitations: [
        expect.objectContaining({
          code: "unknown-within-incomplete-metadata",
          side: "left",
        }),
      ],
    });
    expect(result.coverage).toEqual({
      status: "partial",
      left_status: "partial",
      right_status: "partial",
    });
  });
});

describe("managed member comparison beside user strings", () => {
  it("keeps member deltas and coverage when only #US literals are nonconforming", () => {
    // The method loads "ok", stored with flag 1 where ECMA-335 expects 0.
    const options = {
      ilBody: Buffer.from([(7 << 2) | 2, 0x72, 1, 0, 0, 0x70, 0x26, 0x2a]),
      userStringHeap: Buffer.from([0, 5, 0x6f, 0, 0x6b, 0, 1]),
    };
    const left = inspect(buildManagedPeFixture(options), "/tmp/left-us.dll");
    const right = inspect(buildManagedPeFixture(options), "/tmp/right-us.dll");
    const result = compareManagedMembers(
      { evidenceId: left.evidenceId, result: { ...left.result, fields: [] } },
      {
        evidenceId: right.evidenceId,
        result: { ...right.result, methods: [] },
      },
    );

    expect(left.result.metadata.status).toBe("complete");
    expect(left.result.coverage.state).toBe("complete");
    expect(left.result.user_strings?.state).toBe("partial");
    expect(result.summary).toMatchObject({ added: 1, removed: 1, unknown: 0 });
  });
});

it.each([
  ["wrong member kinds", [0x06, 0x08], [0x00, 0x00, 0x01]],
  ["empty blobs", [], []],
  ["truncated blobs", [0x00, 0x80], [0x06]],
  ["invalid headers", [0x08, 0x00, 0x08], [0x26, 0x08]],
] as const)(
  "keeps equal malformed %s unknown regardless of resolution attestation",
  (_label, methodBytes, fieldBytes) => {
    const side = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from(methodBytes),
        fieldSignature: Buffer.from(fieldBytes),
        ilBody: Buffer.from([0x06, 0x2a]),
      }),
      "/tmp/malformed-signatures.dll",
    );
    expect(side.result.methods[0]?.signature.parse_status).toBe("malformed");
    expect(side.result.fields[0]?.signature.parse_status).toBe("malformed");
    expect(side.result.coverage.state).toBe("partial");

    const comparison = compareManagedMembers(side, side);
    expect(comparison.coverage.status).toBe("partial");
    expect(comparison.summary).toMatchObject({
      unchanged: 0,
      changed: 0,
      added: 0,
      removed: 0,
      unknown: 2,
    });
    for (const item of [...comparison.methods, ...comparison.fields])
      expect(item).toMatchObject({
        status: "unknown",
        match: { status: "matched", confidence: "exact" },
        limitations: [expect.objectContaining({ code: "signature-malformed" })],
      });
  },
);

describe("managed member comparison of undecoded signatures", () => {
  it("remaps renamed methods only when raw signatures and complete normalized IL match", () => {
    const signature = Buffer.from([0x00, 0x00, 0x7f]);
    const left = inspect(
      buildManagedPeFixture({ methodSignature: signature }),
      "/tmp/undecoded-method-before.dll",
    );
    const renamed = inspect(
      buildManagedPeFixture({
        methodSignature: signature,
        methodName: "renamed",
      }),
      "/tmp/undecoded-method-renamed.dll",
    );
    expect(left.result.methods[0]?.signature.parse_status).toBe("unsupported");
    expect(renamed.result.metadata.status).toBe("complete");
    expect(renamed.result.coverage.state).toBe("partial");

    const exact = compareManagedMembers(left, renamed);
    expect(exact.methods).toEqual([
      expect.objectContaining({
        status: "unchanged",
        match: expect.objectContaining({
          status: "matched",
          basis: "exact-il-signature",
          confidence: "exact",
        }),
      }),
    ]);
    expect(exact.summary).toMatchObject({ added: 0, removed: 0, unknown: 0 });

    const changedRaw = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from([0x00, 0x00, 0x7e]),
        methodName: "renamed",
      }),
      "/tmp/undecoded-method-raw-changed.dll",
    );
    const changedBody = inspect(
      buildManagedPeFixture({
        methodSignature: signature,
        methodName: "renamed",
        ilBody: Buffer.from([0x2a]),
      }),
      "/tmp/undecoded-method-il-changed.dll",
    );
    for (const negative of [changedRaw, changedBody]) {
      const result = compareManagedMembers(left, negative);
      expect(result.methods).toHaveLength(2);
      expect(
        result.methods.every((method) => method.match.status !== "matched"),
      ).toBe(true);
    }
  });

  it("pairs undecoded signatures by exact declared type, name, and raw bytes", () => {
    const undecoded = {
      methodSignature: Buffer.from([0x00, 0x00, 0x7f]),
      fieldSignature: Buffer.from([0x06, 0x7f]),
    };
    const left = inspect(
      buildManagedPeFixture(undecoded),
      "/tmp/undecoded-left.dll",
    );
    const right = inspect(
      buildManagedPeFixture(undecoded),
      "/tmp/undecoded-right.dll",
    );
    expect(left.result.metadata.status).toBe("complete");
    expect(left.result.coverage.state).toBe("partial");
    expect(left.result.methods[0]?.signature.parse_status).toBe("unsupported");
    expect(left.result.fields[0]?.signature.parse_status).toBe("unsupported");
    const result = compareManagedMembers(left, right);
    expect(result.summary).toMatchObject({
      unchanged: 1,
      added: 0,
      removed: 0,
      unknown: 1,
    });
    expect(result.methods[0]?.match).toMatchObject({
      status: "matched",
      basis: "exact-il-signature",
    });
    expect(result.fields[0]?.match).toMatchObject({
      status: "matched",
      basis: "exact-signature",
    });
  });

  it("keeps unmatched undecoded members unknown with complete metadata inventories", () => {
    const left = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from([0x00, 0x00, 0x7f]),
        fieldSignature: Buffer.from([0x06, 0x7f]),
      }),
      "/tmp/undecoded-before.dll",
    );
    const right = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from([0x00, 0x00, 0x7e]),
        fieldSignature: Buffer.from([0x06, 0x7e]),
      }),
      "/tmp/undecoded-after.dll",
    );
    expect(right.result.metadata.status).toBe("complete");
    expect(right.result.coverage.state).toBe("partial");
    const result = compareManagedMembers(left, right);
    expect(result.summary).toMatchObject({ added: 0, removed: 0, unknown: 4 });
    for (const item of [...result.methods, ...result.fields])
      expect(item).toMatchObject({
        status: "unknown",
        match: { status: "unmatched" },
        limitations: [
          expect.objectContaining({ code: "signature-not-decoded" }),
        ],
      });
  });

  it("keeps a decoded member unknown beside a same-named undecoded counterpart", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/decoded-before.dll");
    const right = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from([0x00, 0x00, 0x7f]),
        fieldSignature: Buffer.from([0x06, 0x7f]),
      }),
      "/tmp/undecoded-after.dll",
    );
    expect(left.result.methods[0]?.signature.parse_status).toBe("decoded");
    expect(left.result.fields[0]?.signature.parse_status).toBe("decoded");
    expect(right.result.metadata.status).toBe("complete");
    expect(right.result.coverage.state).toBe("partial");
    const result = compareManagedMembers(left, right);
    expect(result.summary).toMatchObject({ added: 0, removed: 0, unknown: 4 });
    for (const item of [...result.methods, ...result.fields])
      expect(item).toMatchObject({
        status: "unknown",
        match: { status: "unmatched" },
        limitations: [
          expect.objectContaining(
            item.left === null
              ? { code: "signature-not-decoded" }
              : { code: "counterpart-signature-not-decoded", side: "right" },
          ),
        ],
      });
  });
});

describe("managed member comparison of selected types", () => {
  it("keeps members outside the other side's selection unknown", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/left-all.dll");
    const right = inspect(buildManagedPeFixture(), "/tmp/right-selected.dll", [
      "Missing.Type",
    ]);
    const result = compareManagedMembers(
      { evidenceId: left.evidenceId, result: left.result },
      { evidenceId: right.evidenceId, result: right.result },
    );

    expect(result.summary).toMatchObject({ added: 0, removed: 0, unknown: 2 });
    expect(result.methods[0]).toMatchObject({
      status: "unknown",
      left: { token: "0x06000001" },
      right: null,
    });
    expect(result.coverage.status).toBe("partial");
    expect(result.limitations).toContainEqual(
      expect.stringMatching(/different declaring types.*unknown/iu),
    );
  });

  it("does not remap members across types neither side observed", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/left-a.dll", [
      "Fixture.Program",
    ]);
    const right = inspect(
      buildManagedPeFixture({
        mvid: Buffer.from("00112233445566778899aabbccddeefe", "hex"),
        typeName: "A",
        typeNamespace: "X",
      }),
      "/tmp/right-b.dll",
      ["X.A"],
    );
    const result = compareManagedMembers(
      { evidenceId: left.evidenceId, result: left.result },
      { evidenceId: right.evidenceId, result: right.result },
    );

    expect(result.matching.exact_il_signature).toBe(0);
    expect(result.summary).toMatchObject({
      unchanged: 0,
      added: 0,
      removed: 0,
      unknown: 4,
    });
  });

  it("compares two identical selections within those types", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/left-sel.dll", [
      "Fixture.Program",
    ]);
    const right = inspect(buildManagedPeFixture(), "/tmp/right-sel.dll", [
      "Fixture.Program",
    ]);
    const result = compareManagedMembers(
      { evidenceId: left.evidenceId, result: left.result },
      { evidenceId: right.evidenceId, result: right.result },
    );

    expect(result.methods[0]).toMatchObject({ status: "unchanged" });
    expect(result.coverage.status).toBe("complete-within-inputs");
    expect(result.limitations).toContainEqual(
      expect.stringMatching(
        /selected declaring types.*Fixture\.Program.*not the whole assembly/iu,
      ),
    );
  });
});

describe("managed member comparison of one signature in several types", () => {
  it("pairs a file with itself when two types hold identical members", () => {
    const inspected = withTwin(
      inspect(buildManagedPeFixture(), "/tmp/twin.dll"),
    );
    const result = compareManagedMembers(inspected, inspected);

    expect(result.matching.ambiguous).toBe(0);
    expect(result.summary).toMatchObject({
      unchanged: 4,
      changed: 0,
      added: 0,
      removed: 0,
      unknown: 0,
    });
    for (const item of [...result.methods, ...result.fields])
      expect(item.right?.token).toBe(item.left?.token);
  });

  it.each([1, 2])(
    "keeps a member with its own changed counterpart beside %i identical members of other types",
    (twins) => {
      const left = inspect(buildManagedPeFixture(), "/tmp/own-before.dll");
      const changed = withTwin(
        inspect(
          buildManagedPeFixture({
            ilBody: Buffer.from([
              0x32, 0x02, 0x7b, 0x02, 0x00, 0x00, 0x04, 0x28, 0x02, 0x00, 0x00,
              0x0a, 0x2a,
            ]),
          }),
          "/tmp/own-after.dll",
        ),
        left,
        twins,
      );
      const result = compareManagedMembers(left, changed);

      expect(result.methods).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: "changed",
            left: expect.objectContaining({
              declaring_type: "Fixture.Program",
            }),
            right: expect.objectContaining({
              declaring_type: "Fixture.Program",
            }),
            match: expect.objectContaining({ basis: "exact-signature" }),
            dimensions: expect.arrayContaining(["cil"]),
          }),
          expect.objectContaining({
            status: "added",
            right: expect.objectContaining({ declaring_type: "Other.Twin" }),
          }),
        ]),
      );
      expect(result.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            status: "unchanged",
            left: expect.objectContaining({
              declaring_type: "Fixture.Program",
            }),
            right: expect.objectContaining({
              declaring_type: "Fixture.Program",
            }),
          }),
          expect.objectContaining({
            status: "added",
            right: expect.objectContaining({ declaring_type: "Other.Twin" }),
          }),
        ]),
      );
      expect(result.summary).toMatchObject({ unknown: 0, removed: 0 });
    },
  );

  it("does not remap a member whose own identity remains on the other side", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/sig-before.dll");
    const changed = withTwin(
      inspect(
        buildManagedPeFixture({
          methodSignature: Buffer.from([0x00, 0x00, 0x08]),
          fieldSignature: Buffer.from([0x06, 0x0a]),
        }),
        "/tmp/sig-after.dll",
      ),
      left,
    );
    const forward = compareManagedMembers(left, changed);
    const backward = compareManagedMembers(changed, left);

    for (const item of [
      ...forward.methods,
      ...forward.fields,
      ...backward.methods,
      ...backward.fields,
    ])
      expect(item.match.status).not.toBe("matched");
    expect(forward.summary).toMatchObject({ removed: 2, added: 4 });
    expect(backward.summary).toMatchObject({ removed: 4, added: 2 });
  });

  it("does not remap by structural shape a method whose own identity remains on the other side", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/shape-before.dll");
    const changed = withTwin(
      inspect(
        buildManagedPeFixture({
          methodSignature: Buffer.from([0x00, 0x00, 0x08]),
        }),
        "/tmp/shape-after.dll",
      ),
      left,
    );
    const [own, twin] = changed.result.methods;
    if (own === undefined || twin === undefined)
      throw new Error("Expected two methods");
    const result = compareManagedMembers(left, {
      ...changed,
      result: {
        ...changed.result,
        methods: [
          own,
          {
            ...twin,
            body: { ...twin.body, normalized_il_sha256: "0".repeat(64) },
          },
        ],
      },
    });

    for (const item of result.methods)
      expect(item.match.status).not.toBe("matched");
  });
});

describe("managed member comparison remaps around kept identities", () => {
  it("does not hide a member whose own identity remains in an ambiguous remap group", () => {
    const left = inspect(buildManagedPeFixture(), "/tmp/group-before.dll");
    const changed = withTwin(
      inspect(
        buildManagedPeFixture({
          methodSignature: Buffer.from([0x00, 0x00, 0x08]),
          fieldSignature: Buffer.from([0x06, 0x0a]),
        }),
        "/tmp/group-after.dll",
      ),
      left,
      2,
    );
    const result = compareManagedMembers(left, changed);

    expect(result.matching.ambiguous).toBe(0);
    expect(result.summary).toMatchObject({ removed: 2, added: 6 });
  });

  it("remaps to the one candidate whose own identity is not kept elsewhere", () => {
    const base = inspect(buildManagedPeFixture(), "/tmp/kept-base.dll");
    const changedSignature = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from([0x00, 0x00, 0x08]),
      }),
      "/tmp/kept-signature.dll",
    );
    const left = withTwin(base, changedSignature);
    const twins = withTwin(base, base, 2);
    const right = {
      ...twins,
      result: { ...twins.result, methods: twins.result.methods.slice(1) },
    };
    const result = compareManagedMembers(left, right);

    expect(result.methods).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          left: expect.objectContaining({ declaring_type: "Fixture.Program" }),
          right: expect.objectContaining({ declaring_type: "Other.Twin3" }),
          match: expect.objectContaining({
            status: "matched",
            basis: "exact-il-signature",
          }),
        }),
      ]),
    );
    expect(
      result.methods.filter(({ match }) => match.status === "ambiguous"),
    ).toEqual([]);
  });
});

interface MemberRow {
  readonly token: number;
  readonly owner?: "Twin" | "Other" | null;
  readonly name?: string;
  readonly signature?: string;
  readonly raw?: string;
  readonly undecoded?: true;
  readonly il?: string;
  readonly stack?: number;
}

const contestedSide = (
  kind: "methods" | "fields",
  rows: readonly MemberRow[],
) => {
  const base = inspect(buildManagedPeFixture(), "/fixture/contested.dll");
  const [method] = base.result.methods;
  const [field] = base.result.fields;
  if (method === undefined || field === undefined)
    throw new Error("Expected a fixture method and field");
  const owners = {
    Twin: namedTypeFact("Twin", "Other", "0x02000003"),
    Other: namedTypeFact("Other", "Other", "0x02000004"),
  };
  const declared = ({ token, owner, name, ...row }: MemberRow) => ({
    token: `0x0${kind === "methods" ? "6" : "4"}00000${String(token)}`,
    ...(owner === undefined
      ? {}
      : {
          declaring_type: owner === null ? null : owners[owner].full_name,
          declaring_type_token: owner === null ? null : owners[owner].token,
        }),
    ...(name === undefined ? {} : { name }),
    signature: {
      ...(kind === "methods" ? method : field).signature,
      raw_sha256: (row.raw ?? row.signature ?? "a").repeat(64),
      resolved_sha256: (row.signature ?? "a").repeat(64),
      ...(row.undecoded
        ? {
            parse_status: "unsupported" as const,
            kind: "unknown" as const,
            resolved_sha256: null,
          }
        : {}),
    },
  });
  return {
    ...base,
    result: {
      ...base.result,
      types: [...base.result.types, owners.Twin, owners.Other],
      methods:
        kind === "methods"
          ? rows.map((row) => ({
              ...method,
              ...declared(row),
              body: {
                ...method.body,
                normalized_il_sha256: (row.il ?? "a").repeat(64),
                max_stack: row.stack ?? 1,
              },
            }))
          : [],
      fields:
        kind === "fields"
          ? rows.map((row) => ({ ...field, ...declared(row) }))
          : [],
    },
  };
};

it.each<{
  name: string;
  kind?: "methods" | "fields";
  left: readonly MemberRow[];
  right: readonly MemberRow[];
  expected: readonly string[];
}>([
  {
    name: "renamed fields that share a signature",
    kind: "fields",
    left: [{ token: 1 }, { token: 2, name: "other" }],
    right: [
      { token: 1, name: "moved" },
      { token: 2, name: "renamed" },
    ],
    expected: ["ambiguous field-signature 1,2:1,2 ambiguous-signature"],
  },
  {
    name: "a decoded method beside an ambiguous undecoded group",
    left: [{ token: 1, signature: "b", undecoded: true }, { token: 2 }],
    right: [
      { token: 1, signature: "b", undecoded: true },
      { token: 2, signature: "b", undecoded: true },
    ],
    expected: [
      "ambiguous exact-il-signature 1:1,2 ambiguous-il-signature",
      "unmatched none 2:- counterpart-signature-not-decoded",
    ],
  },
  {
    name: "a moved copy of a method whose own identity is in an ambiguous group",
    left: [{ token: 2, signature: "b", undecoded: true }, { token: 1 }],
    right: [
      { token: 1, signature: "b", undecoded: true },
      { token: 2, signature: "b", undecoded: true },
      { token: 3, owner: "Twin" },
    ],
    expected: [
      "added none -:3",
      "ambiguous exact-il-signature 2:1,2 ambiguous-il-signature",
      "unmatched none 1:- counterpart-signature-not-decoded",
    ],
  },
  {
    name: "two moved methods of the same shape",
    left: [{ token: 1 }],
    right: [
      { token: 2, owner: "Twin", il: "b" },
      { token: 3, owner: "Other", il: "b" },
    ],
    expected: [
      "ambiguous structural-method-shape 1:2,3 ambiguous-method-shape",
    ],
  },
  {
    name: "a renamed copy beside an ownerless candidate",
    left: [{ token: 1 }],
    right: [
      { token: 1, owner: null },
      { token: 2, owner: "Twin", name: "Copy" },
    ],
    expected: [
      "ambiguous exact-il-signature 1:1,2 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "changed methods beside an ownerless one with the same signature",
    left: [
      { token: 1, il: "a", stack: 1 },
      { token: 2, owner: null, il: "b", stack: 2 },
    ],
    right: [{ token: 1, il: "c", stack: 3 }],
    expected: [
      "ambiguous exact-signature 1,2:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "an ownerless method whose raw signature bytes differ across builds",
    left: [
      { token: 1, signature: "e", raw: "a", il: "a", stack: 1 },
      { token: 2, owner: null, signature: "e", raw: "a", il: "b", stack: 2 },
    ],
    right: [{ token: 1, signature: "e", raw: "f", il: "c", stack: 3 }],
    expected: [
      "ambiguous exact-signature 1,2:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "undecoded fields beside an ownerless one with the same signature",
    kind: "fields",
    left: [
      { token: 1, undecoded: true },
      { token: 2, owner: null, undecoded: true },
    ],
    right: [{ token: 1, undecoded: true }],
    expected: [
      "ambiguous exact-signature 1,2:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "a remap that depends on an ownerless pair already held",
    left: [
      { token: 1, owner: "Twin", name: "M" },
      { token: 2, owner: null, name: "M", signature: "b", il: "b" },
      {
        token: 3,
        owner: "Other",
        name: "D",
        signature: "b",
        il: "b",
        stack: 2,
      },
    ],
    right: [
      { token: 1, name: "N", signature: "c", il: "c" },
      { token: 2, owner: null, name: "M", signature: "b", il: "b" },
      { token: 3, owner: "Twin", name: "M", signature: "d", il: "d", stack: 3 },
    ],
    expected: [
      "added none -:1",
      "ambiguous exact-il-signature 2,3:2 declaring-type-name-not-resolved",
      "unmatched none -:3 counterpart-declaring-type-name-not-resolved",
      "unmatched none 1:- counterpart-declaring-type-name-not-resolved",
    ],
  },
  {
    name: "changed counterparts after an ownerless candidate is held",
    left: [
      { token: 1, il: "a", stack: 1 },
      { token: 2, owner: null, il: "b", stack: 2 },
    ],
    right: [
      { token: 1, il: "c", stack: 3 },
      { token: 2, owner: "Twin", name: "Copy", il: "b", stack: 2 },
    ],
    expected: [
      "ambiguous exact-il-signature 2:2 declaring-type-name-not-resolved",
      "ambiguous exact-signature 1:1 ambiguous-signature",
    ],
  },
  {
    name: "a method beside an ownerless one of the same shape",
    left: [{ token: 1 }, { token: 2, owner: null }],
    right: [{ token: 1, il: "b" }],
    expected: [
      "ambiguous structural-method-shape 1,2:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "a lone ownerless method with an identical payload",
    left: [{ token: 1, owner: null }],
    right: [{ token: 1, owner: null }],
    expected: [
      "ambiguous exact-il-signature 1:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "an ownerless method beside a resolved copy",
    left: [{ token: 1, owner: null }],
    right: [{ token: 1, owner: null }, { token: 2 }],
    expected: [
      "ambiguous exact-il-signature 1:1,2 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "a resolved copy beside an ownerless competitor",
    left: [{ token: 1 }, { token: 2, owner: null }],
    right: [{ token: 1 }],
    expected: [
      "ambiguous exact-il-signature 1,2:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "an ownerless method beside a renamed method of the same shape",
    left: [{ token: 1, owner: null }],
    right: [
      { token: 1, owner: null, il: "b" },
      { token: 2, name: "Bar", il: "b" },
    ],
    expected: [
      "ambiguous structural-method-shape 1:1,2 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "ownerless methods under different names",
    left: [{ token: 1, owner: null }],
    right: [{ token: 1, owner: null, name: "Renamed" }],
    expected: [
      "ambiguous exact-il-signature 1:1 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "ownerless methods that share a body",
    left: [
      { token: 1, owner: null, name: "p" },
      { token: 2, owner: null, name: "q" },
    ],
    right: [
      { token: 1, owner: null, name: "p" },
      { token: 2, owner: null, name: "q" },
    ],
    expected: [
      "ambiguous exact-il-signature 1,2:1,2 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "ownerless fields that share a signature",
    kind: "fields",
    left: [
      { token: 1, owner: null, name: "a" },
      { token: 2, owner: null, name: "b" },
    ],
    right: [
      { token: 1, owner: null, name: "a" },
      { token: 2, owner: null, name: "b" },
    ],
    expected: [
      "ambiguous field-signature 1,2:1,2 declaring-type-name-not-resolved",
    ],
  },
  {
    name: "an ownerless method and its only resolved candidate",
    left: [{ token: 1, owner: null }],
    right: [{ token: 2, owner: "Twin" }],
    expected: [
      "ambiguous exact-il-signature 1:2 declaring-type-name-not-resolved",
    ],
  },
])(
  "does not pair $name in either direction",
  ({ kind = "methods", left, right, expected }) => {
    const sides = [
      contestedSide(kind, left),
      contestedSide(kind, right),
    ] as const;
    for (const reversed of [false, true]) {
      const result = reversed
        ? compareManagedMembers(sides[1], sides[0])
        : compareManagedMembers(sides[0], sides[1]);
      const rows = result[kind].map(
        ({ status, match, limitations, ...item }) => {
          const tokens = (side: "left" | "right") =>
            (match.status === "ambiguous"
              ? match[`candidate_${side}_tokens`]
              : [item[side]?.token ?? "-"]
            )
              .map((token) => token.at(-1))
              .join();
          const [before, after] = [tokens("left"), tokens("right")];
          const outcome = status === "unknown" ? match.status : status;
          return [
            reversed && outcome === "removed" ? "added" : outcome,
            match.basis,
            reversed ? `${after}:${before}` : `${before}:${after}`,
            ...limitations.map(({ code }) => code),
          ].join(" ");
        },
      );
      expect(rows.sort()).toEqual(expected);
      const added = rows.filter((row) => row.startsWith("added")).length;
      expect(result.matching.ambiguous).toBe(
        rows.filter((row) => row.startsWith("ambiguous")).length,
      );
      expect(result.summary).toEqual({
        added: reversed ? 0 : added,
        removed: reversed ? added : 0,
        changed: 0,
        unchanged: 0,
        unknown: rows.length - added,
      });
    }
  },
);

const LIST_REFERENCE = {
  namespace: "System.Collections.Generic",
  name: "List`1",
};
const leftBuild = {
  typeReferences: [LIST_REFERENCE],
};
const rightBuild = {
  additionalEmptyTypes: 1,
  typeReferences: [{ namespace: "System", name: "Uri" }, LIST_REFERENCE],
};
const leftTypes = { list: (2 << 2) | 1, program: 1 << 2 };
const rightTypes = { list: (3 << 2) | 1, program: 2 << 2 };
const fieldSignature = (types: typeof leftTypes) =>
  Buffer.from([0x06, 0x15, 0x12, types.list, 0x01, 0x12, types.program]);
const methodSignature = (types: typeof leftTypes) =>
  Buffer.from([
    0x00,
    0x01,
    0x15,
    0x12,
    types.list,
    0x01,
    0x12,
    types.program,
    0x12,
    types.program,
  ]);
const changedIl = Buffer.from([
  0x32, 0x02, 0x7b, 0x02, 0x00, 0x00, 0x04, 0x28, 0x02, 0x00, 0x00, 0x0a, 0x2a,
]);

const compareBuilds = (
  left: Parameters<typeof buildManagedPeFixture>[0],
  right: Parameters<typeof buildManagedPeFixture>[0],
) => {
  const leftInspection = inspect(
    buildManagedPeFixture(left),
    "/tmp/left-build.dll",
  );
  const rightInspection = inspect(
    buildManagedPeFixture(right),
    "/tmp/right-build.dll",
  );
  return compareManagedMembers(
    { evidenceId: leftInspection.evidenceId, result: leftInspection.result },
    {
      evidenceId: rightInspection.evidenceId,
      result: rightInspection.result,
    },
  );
};

describe("managed member comparison across builds", () => {
  it("pairs members whose signatures name the same types at different metadata rows", () => {
    const result = compareBuilds(
      {
        ...leftBuild,
        fieldSignature: fieldSignature(leftTypes),
        methodSignature: methodSignature(leftTypes),
      },
      {
        ...rightBuild,
        fieldSignature: fieldSignature(rightTypes),
        methodSignature: methodSignature(rightTypes),
      },
    );

    expect(result.methods).toEqual([
      expect.objectContaining({
        status: "unchanged",
        dimensions: [],
        match: expect.objectContaining({ basis: "exact-il-signature" }),
      }),
    ]);
    expect(result.fields).toEqual([
      expect.objectContaining({
        status: "unchanged",
        match: expect.objectContaining({ basis: "field-signature" }),
      }),
    ]);
    for (const member of [...result.methods, ...result.fields]) {
      if (member.left === null || member.right === null)
        throw new Error("Missing paired member identity");
      expect(member.left.signature_sha256).not.toBe(
        member.right.signature_sha256,
      );
    }
  });

  it("pairs a method by declared type, name, and resolved signature when its CIL changed", () => {
    const result = compareBuilds(
      { ...leftBuild, methodSignature: methodSignature(leftTypes) },
      {
        ...rightBuild,
        methodSignature: methodSignature(rightTypes),
        ilBody: changedIl,
      },
    );

    expect(result.methods).toEqual([
      expect.objectContaining({
        status: "changed",
        dimensions: ["cil", "availability"],
        match: expect.objectContaining({ basis: "exact-signature" }),
      }),
    ]);
  });

  it("pairs a renamed method by structural shape when its signature names the same types", () => {
    const result = compareBuilds(
      { ...leftBuild, methodSignature: methodSignature(leftTypes) },
      {
        ...rightBuild,
        methodName: "Renamed",
        methodSignature: methodSignature(rightTypes),
        ilBody: changedIl,
      },
    );

    expect(result.methods).toEqual([
      expect.objectContaining({
        status: "changed",
        match: expect.objectContaining({
          basis: "structural-method-shape",
          confidence: "high",
        }),
      }),
    ]);
  });

  it("does not pair members whose identical signature bytes name different types", () => {
    const result = compareBuilds(
      {
        fieldSignature: Buffer.from([0x06, 0x12, leftTypes.program]),
        methodSignature: Buffer.from([0x00, 0x00, 0x12, leftTypes.program]),
      },
      {
        additionalEmptyTypes: 1,
        fieldSignature: Buffer.from([0x06, 0x12, leftTypes.program]),
        methodSignature: Buffer.from([0x00, 0x00, 0x12, leftTypes.program]),
      },
    );

    expect(result.methods.map(({ status }) => status).sort()).toEqual([
      "added",
      "removed",
    ]);
    expect(result.fields.map(({ status }) => status).sort()).toEqual([
      "added",
      "removed",
    ]);
  });
});

describe("managed member comparison of resolved signatures", () => {
  it("pairs a partially decoded field by declared type, name, and resolved signature", () => {
    const result = compareBuilds(
      { fieldSignature: Buffer.from([0x06, 0x12, leftTypes.program, 0x00]) },
      {
        additionalEmptyTypes: 1,
        fieldSignature: Buffer.from([0x06, 0x12, rightTypes.program, 0x00]),
      },
    );

    expect(result.fields).toEqual([
      expect.objectContaining({
        status: "unchanged",
        match: expect.objectContaining({ basis: "exact-signature" }),
      }),
    ]);
  });

  it("does not pair a raw digest with an equal resolved digest", () => {
    const programDigest = createHash("sha256")
      .update(Buffer.from([0]))
      .update("Fixture")
      .update(Buffer.from([0]))
      .update("Program")
      .digest();
    const left = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.from([0x00, 0x00, 0x12, leftTypes.program]),
      }),
      "/tmp/left-collision.dll",
    );
    const right = inspect(
      buildManagedPeFixture({
        methodSignature: Buffer.concat([
          Buffer.from([0x00, 0x00, 0x12, 0xff]),
          programDigest,
        ]),
      }),
      "/tmp/right-collision.dll",
    );
    const [leftMethod] = left.result.methods;
    const [rightMethod] = right.result.methods;
    expect(rightMethod?.signature.resolved_sha256).toBeNull();
    expect(rightMethod?.signature.raw_sha256).toBe(
      leftMethod?.signature.resolved_sha256,
    );

    const result = compareManagedMembers(
      { evidenceId: left.evidenceId, result: left.result },
      { evidenceId: right.evidenceId, result: right.result },
    );

    expect(
      result.methods.filter(({ match }) => match.status === "matched"),
    ).toEqual([]);
  });

  it("refuses members beside a null signature resolution", () => {
    const side = inspect(
      buildManagedPeFixture(),
      "/tmp/unattested-resolution.dll",
    );
    expect(side.result.methods.length).toBeGreaterThan(0);
    expect(
      managedMemberInspectionSchema
        .safeParse({ ...side.result, signature_resolution: null })
        .error?.issues.map(({ path }) => path),
    ).toEqual(expect.arrayContaining([["methods"], ["fields"]]));
  });
});

describe("managed member comparison of nested signature types", () => {
  const fieldOfType = (codedIndex: number) =>
    Buffer.from([0x06, 0x12, codedIndex]);
  const statuses = (result: ReturnType<typeof compareBuilds>) =>
    result.fields.map(({ status }) => status).sort();

  it("pairs a nested TypeDef by its enclosing type at different rows", () => {
    const result = compareBuilds(
      {
        additionalEmptyTypes: 1,
        nestedTypes: [[2, 1]],
        fieldSignature: fieldOfType(2 << 2),
      },
      {
        additionalEmptyTypes: 2,
        nestedTypes: [[3, 1]],
        fieldSignature: fieldOfType(3 << 2),
      },
    );

    expect(statuses(result)).toEqual(["unchanged"]);
  });

  it("tells same-named TypeDefs apart by their enclosing types", () => {
    const result = compareBuilds(
      {
        additionalEmptyTypes: 2,
        nestedTypes: [[2, 1]],
        fieldSignature: fieldOfType(2 << 2),
      },
      { additionalEmptyTypes: 2, fieldSignature: fieldOfType(2 << 2) },
    );

    expect(statuses(result)).toEqual(["added", "removed"]);
  });

  it("does not name a TypeDef whose nesting is cyclic", () => {
    const bytes = buildManagedPeFixture({
      additionalEmptyTypes: 2,
      nestedTypes: [
        [1, 2],
        [2, 1],
      ],
      fieldSignature: fieldOfType(1 << 2),
    });
    const field = inspect(bytes, "/tmp/cyclic.dll").result.fields[0];

    expect(field?.signature.parse_status).toBe("decoded");
    expect(field?.signature.resolved_sha256).toBeNull();
  });

  const enumerator = (enclosingRow: number) => ({
    namespace: "",
    name: "Enumerator",
    enclosingRow,
  });
  const list = { namespace: "System.Collections.Generic", name: "List`1" };
  const dictionary = {
    namespace: "System.Collections.Generic",
    name: "Dictionary`2",
  };

  it("pairs a nested TypeRef by its enclosing TypeRef at different rows", () => {
    const result = compareBuilds(
      {
        typeReferences: [list, enumerator(2)],
        fieldSignature: fieldOfType((3 << 2) | 1),
      },
      {
        typeReferences: [dictionary, list, enumerator(3)],
        fieldSignature: fieldOfType((4 << 2) | 1),
      },
    );

    expect(statuses(result)).toEqual(["unchanged"]);
  });

  it("tells same-named TypeRefs apart by their enclosing TypeRefs", () => {
    const result = compareBuilds(
      {
        typeReferences: [list, enumerator(2)],
        fieldSignature: fieldOfType((3 << 2) | 1),
      },
      {
        typeReferences: [dictionary, enumerator(2)],
        fieldSignature: fieldOfType((3 << 2) | 1),
      },
    );

    expect(statuses(result)).toEqual(["added", "removed"]);
  });
});

describe("managed member comparison of unresolved signatures", () => {
  const typeSpecs = [Buffer.from([0x1d, 0x08]), Buffer.from([0x1d, 0x0e])];
  const unresolvedAt = (row: number) => ({
    typeSpecSignatures: typeSpecs,
    methodSignature: Buffer.from([0x00, 0x00, 0x12, (row << 2) | 2]),
  });
  const resolved = {
    methodSignature: Buffer.from([0x00, 0x00, 0x12, leftTypes.program]),
  };
  const methodLimitations = (result: ReturnType<typeof compareBuilds>) =>
    result.methods.map(({ status, limitations }) => [
      status,
      limitations.map(({ code, side }) => ({ code, side })),
    ]);
  const notResolved = [{ code: "signature-not-resolved" }];

  it("does not establish unchanged signatures from identical unresolved row bytes", () => {
    const result = compareBuilds(unresolvedAt(1), {
      ...unresolvedAt(1),
      typeSpecSignatures: [...typeSpecs].reverse(),
    });
    expect(methodLimitations(result)).toEqual([["unknown", notResolved]]);
  });

  it("retains a known CIL change beside an unresolved signature", () => {
    const result = compareBuilds(unresolvedAt(1), {
      ...unresolvedAt(1),
      ilBody: Buffer.from([0x0a, 0x17, 0x2a]),
    });
    expect(methodLimitations(result)).toEqual([["changed", notResolved]]);
    expect(result.methods[0]?.dimensions).toContain("cil");
  });

  it("keeps a partially decoded field's unresolved type unknown after pairing", () => {
    const fieldSignature = Buffer.from([0x06, 0x12, (1 << 2) | 2, 0xff]);
    const result = compareBuilds(
      { typeSpecSignatures: typeSpecs, fieldSignature },
      { typeSpecSignatures: [...typeSpecs].reverse(), fieldSignature },
    );
    expect(result.fields).toEqual([
      expect.objectContaining({
        status: "unknown",
        limitations: [
          expect.objectContaining({ code: "signature-not-resolved" }),
        ],
      }),
    ]);
  });

  it("retains unknown signatures when every member has an unresolved operand", () => {
    const at = (row: number) => ({
      ...unresolvedAt(row),
      fieldSignature: Buffer.from([0x06, 0x12, (row << 2) | 2]),
    });
    const result = compareBuilds(at(1), at(2));
    expect(
      [...result.methods, ...result.fields].map(({ status }) => status),
    ).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("keeps an unmatched unresolved method unknown in a resolved comparison", () => {
    for (const result of [
      compareBuilds(unresolvedAt(1), unresolvedAt(2)),
      compareBuilds(unresolvedAt(2), unresolvedAt(1)),
    ])
      expect(methodLimitations(result)).toEqual([
        ["unknown", notResolved],
        ["unknown", notResolved],
      ]);
  });

  it("keeps a resolved method unknown beside an unresolved same-named counterpart", () => {
    for (const [left, right] of [
      [unresolvedAt(1), resolved],
      [resolved, unresolvedAt(1)],
    ] as const) {
      const result = compareBuilds(left, right);
      const unresolvedSide = left === resolved ? "right" : "left";
      expect(
        result.methods.map(({ status, left: leftItem, limitations }) => [
          status,
          (leftItem === null) === (unresolvedSide === "left")
            ? "resolved"
            : "unresolved",
          limitations.map(({ code, side }) => ({ code, side })),
        ]),
      ).toEqual(
        expect.arrayContaining([
          ["unknown", "unresolved", notResolved],
          [
            "unknown",
            "resolved",
            [
              {
                code: "counterpart-signature-not-resolved",
                side: unresolvedSide,
              },
            ],
          ],
        ]),
      );
    }
  });
});

const namedTypeFact = (
  typeName: string,
  typeNamespace: string,
  token: string,
) => {
  const type = inspect(
    buildManagedPeFixture({ typeName, typeNamespace }),
    `/fixture/${typeNamespace}/${typeName}.dll`,
  ).result.types.find(
    (type) => type.name === typeName && type.namespace === typeNamespace,
  );
  if (type === undefined || type.name_sha256 === null)
    throw new Error("Expected a named fixture TypeDef");
  return { ...type, token };
};

const withTwin = (
  inspected: ReturnType<typeof inspect>,
  source: ReturnType<typeof inspect> = inspected,
  count = 1,
): ReturnType<typeof inspect> => {
  const [method] = source.result.methods;
  const [field] = source.result.fields;
  if (method === undefined || field === undefined)
    throw new Error("Expected a fixture method and field");
  const rows = Array.from({ length: count }, (_, index) => index + 2);
  const types = rows.map((row) =>
    namedTypeFact(
      row === 2 ? "Twin" : `Twin${String(row)}`,
      "Other",
      `0x0200000${String(row + 1)}`,
    ),
  );
  const twin = (row: number) => ({
    declaring_type: types[row - 2]!.full_name,
    declaring_type_token: types[row - 2]!.token,
  });
  const caller = (row: number) => ({
    caller_token: `0x0600000${String(row)}`,
    caller: `${twin(row).declaring_type}.${method.name}`,
  });
  return {
    ...inspected,
    result: {
      ...inspected.result,
      types: [...inspected.result.types, ...types],
      methods: [
        ...inspected.result.methods,
        ...rows.map((row) => ({
          ...method,
          ...twin(row),
          token: `0x0600000${String(row)}`,
        })),
      ],
      fields: [
        ...inspected.result.fields,
        ...rows.map((row) => ({
          ...field,
          ...twin(row),
          token: `0x0400000${String(row)}`,
        })),
      ],
      call_edges: [
        ...inspected.result.call_edges,
        ...rows.flatMap((row) =>
          source.result.call_edges
            .filter((edge) => edge.caller_token === method.token)
            .map((edge) => ({ ...edge, ...caller(row) })),
        ),
      ],
      field_accesses: [
        ...inspected.result.field_accesses,
        ...rows.flatMap((row) =>
          source.result.field_accesses
            .filter((edge) => edge.method_token === method.token)
            .map((edge) => {
              const identity = caller(row);
              return {
                ...edge,
                method_token: identity.caller_token,
                method: identity.caller,
              };
            }),
        ),
      ],
    },
  };
};

describe("historical managed definition names", () => {
  const archived = (
    mvidByte: number,
    missing: "TypeDef" | "MethodDef" | "Field" | null,
  ) => {
    const side = inspect(
      buildManagedPeFixture({
        mvid: Buffer.alloc(16, mvidByte),
        ...(missing === null ? { typeNamespace: "" } : {}),
      }),
      `/fixture/archive-${String(mvidByte)}.dll`,
    );
    const { result } = side;
    const historical = {
      ...result,
      types:
        missing === "TypeDef"
          ? result.types.map((row) => ({
              ...row,
              name: "",
              full_name: "Fixture.",
              name_sha256:
                "dbf9451565745937fb93b7371d62c715b3c10ab1e76f6a2c2b7c8ee877d6f4b7",
            }))
          : result.types,
      methods: result.methods.map((row) => ({
        ...row,
        ...(missing === "TypeDef" ? { declaring_type: "Fixture." } : {}),
        ...(missing === "MethodDef" ? { name: "" } : {}),
      })),
      fields:
        missing === "Field"
          ? result.fields.map((row) => ({ ...row, name: "" }))
          : result.fields,
    };
    return {
      ...side,
      result: managedMemberInspectionSchema.parse(historical),
    };
  };

  it.each(["TypeDef", "MethodDef", "Field"] as const)(
    "keeps a recorded empty %s name from establishing cross-build identity",
    (missing) => {
      const left = archived(0x11, missing);
      const right = archived(0x22, missing);
      const source = JSON.stringify(left.result);
      const comparison = compareManagedMembers(left, right);

      expect(comparison.coverage).toEqual({
        status: "partial",
        left_status: "complete",
        right_status: "complete",
      });
      const members =
        missing === "Field" ? comparison.fields : comparison.methods;
      expect(members.map(({ status, match }) => [status, match.basis])).toEqual(
        [
          ["unknown", "none"],
          ["unknown", "none"],
        ],
      );
      expect(comparison.left).toMatchObject({
        metadata_status: "complete",
        methods_total: 1,
      });
      expect(JSON.stringify(left.result)).toBe(source);
    },
  );

  it("keeps archived unqualified type names comparable when the namespace is empty", () => {
    const comparison = compareManagedMembers(
      archived(0x11, null),
      archived(0x22, null),
    );
    expect(comparison.coverage.status).toBe("complete-within-inputs");
    expect(comparison.methods).toEqual([
      expect.objectContaining({ status: "unchanged" }),
    ]);
  });

  it("discards historical nominal digests that include a recorded empty enclosing name", () => {
    const archive = (path: string, mvidByte: number) => {
      const bytes = buildManagedNestedTypeFixture();
      const pe = readManagedPeLayout(bytes);
      if (pe.cli === null) throw new Error("Fixture omitted CLI metadata");
      const { rva, size } = pe.cli.metadata;
      const layout = readManagedMetadataLayout(
        bytes,
        pe.rvaToOffset(rva, size, "fixture"),
        size,
      );
      if (layout.guid.kind !== "available")
        throw new Error("Fixture omitted #GUID");
      bytes.fill(
        mvidByte,
        layout.guid.stream.offset,
        layout.guid.stream.offset + 16,
      );
      const source = inspect(bytes, path);
      const types = source.result.types.map((row) =>
        row.token === "0x02000002"
          ? { ...row, name: "", full_name: "Fixture." }
          : row,
      );
      const methods = source.result.methods.map((row) =>
        row.token === "0x06000002" ? { ...row, name: "KnownSibling" } : row,
      );
      return {
        ...source,
        result: managedMemberInspectionSchema.parse({
          ...source.result,
          types,
          methods,
        }),
      };
    };
    const comparison = compareManagedMembers(
      archive("/fixture/archive-enclosing-left.dll", 0x11),
      archive("/fixture/archive-enclosing-right.dll", 0x22),
    );
    expect(
      comparison.methods
        .filter(({ match }) => match.status === "matched")
        .map(({ left }) => left?.token),
    ).toEqual(["0x06000002"]);
    expect(comparison.methods).toContainEqual(
      expect.objectContaining({
        status: "unknown",
        match: expect.objectContaining({
          status: "ambiguous",
          candidate_left_tokens: ["0x06000001", "0x06000003"],
          candidate_right_tokens: ["0x06000001", "0x06000003"],
        }),
      }),
    );
  });
});

const inspect = (bytes: Buffer, path: string, typeNames?: string[]) => {
  const target = managedPeFixtureTarget(bytes, path);
  const result = inspectManagedMembersBytes(
    bytes,
    target,
    typeNames === undefined ? {} : { typeNames },
  );
  return {
    result,
    evidenceId: `ev_${hash(Buffer.from(path))}`,
  };
};
