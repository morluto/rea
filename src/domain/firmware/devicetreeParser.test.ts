import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { completeSteps } from "../../../tests/support/completeSteps.js";
import { readDevicetreeSummary } from "../analysisView/devicetreeSummarySource.js";
import {
  DEVICETREE_READ_BUDGETS,
  type Devicetree,
  devicetreeSchema,
  inspectDevicetreeInputSchema,
} from "./devicetree.js";
import {
  devicetreeLimitFailure,
  parseDevicetree,
  parseDevicetreeSteps,
} from "./devicetreeParser.js";
import {
  cells,
  devicetreeFixture,
  dtString,
  emptyStringsAtReservationBoundaryFixture,
  type FixtureNode,
} from "./devicetree.fixture.js";
const RESERVATION_ORACLE: {
  readonly cases: readonly {
    readonly version: 16 | 17;
    readonly table_hex: string;
    readonly reservations: readonly {
      readonly address: string;
      readonly size: string;
    }[];
  }[];
} = JSON.parse(
  readFileSync(
    new URL(
      "../../../tests/fixtures/devicetree-reservations/oracle.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const parse = (b: Buffer, limits = {}) =>
  parseDevicetree(
    b,
    {
      path: "/board.dtb",
      bytes: b.length,
      sha256: createHash("sha256").update(b).digest("hex"),
    },
    inspectDevicetreeInputSchema.parse({ path: "/board.dtb", ...limits }),
  ).report;
const parseTreeWithChildren = (children: FixtureNode[]) =>
  parse(devicetreeFixture({ name: "", children }));
describe("flattened devicetree", () => {
  it.each(RESERVATION_ORACLE.cases)(
    "reads the 64-bit reservations libfdt wrote for v$version",
    ({ version, table_hex, reservations }) => {
      const source = devicetreeFixture(undefined, version);
      const start = source.readUInt32BE(16);
      const end = source.readUInt32BE(8);
      const table = Buffer.from(table_hex, "hex");
      const bytes = Buffer.concat([
        source.subarray(0, start),
        table,
        source.subarray(end),
      ]);
      for (const field of [4, 8, 12])
        bytes.writeUInt32BE(
          source.readUInt32BE(field) + table.length - (end - start),
          field,
        );
      const report = parse(bytes);
      expect(report.header.version).toBe(version);
      expect(report.coverage.status).toBe("complete");
      expect(report.reservations).toEqual(
        reservations.map((row, index) => ({
          offset: start + index * 16,
          ...row,
        })),
      );
    },
  );
  it.each([16, 17])(
    "decodes v%s with derived facts and unresolved references",
    (version) => {
      const report = devicetreeSchema.parse(
        parse(devicetreeFixture(undefined, version)),
      );
      expect(report.summary).toMatchObject({
        compatible: ["test,board"],
        model: "Test board",
        bootargs: "console=ttyS0",
        aliases: [{ name: "serial0", path: "/serial@1000" }],
      });
      expect(report.reservations[0]).toMatchObject({
        address: "0x80000000",
        size: "0x1000",
      });
      expect(
        report.nodes
          .find((n) => n.path === "/serial@1000")
          ?.properties.find((p) => p.name === "reg")?.derived.reg,
      ).toEqual([{ address: "0x1000", size: "0x100" }]);
      expect(report.references.map((r) => r.target)).toEqual([
        null,
        "/serial@1000",
      ]);
    },
  );
  it.each([
    [
      "overlapping blocks",
      (b: Buffer) => {
        b.writeUInt32BE(72, 12);
        return b;
      },
      "Overlapping FDT blocks",
    ],
    [
      "unterminated node",
      (b: Buffer) => {
        b.fill(65, 76, b.readUInt32BE(12));
        return b;
      },
      "Unterminated FDT name",
    ],
    [
      "bad string offset",
      (b: Buffer) => {
        b.writeUInt32BE(0xffffffff, 88);
        return b;
      },
      "FDT property string offset out of range",
    ],
    [
      "misaligned structure",
      (b: Buffer) => {
        b.writeUInt32BE(73, 8);
        return b;
      },
      "Misaligned FDT block",
    ],
    [
      "missing end",
      (b: Buffer) => {
        b.writeUInt32BE(4, b.readUInt32BE(12) - 4);
        return b;
      },
      "Missing FDT_END",
    ],
  ] as const)("rejects %s", (_name, mutate, message) =>
    expect(() => parse(mutate(devicetreeFixture()))).toThrow(
      expect.objectContaining({
        _tag: "ParseFailureError",
        kind: "malformed",
        message,
      }),
    ),
  );
  it.each([
    [4, 28],
    [32, 40],
  ])(
    "reports an FDT header cut to %i bytes as truncated",
    (availableBytes, requiredBytes) => {
      expect(() =>
        parse(devicetreeFixture().subarray(0, availableBytes)),
      ).toThrow(
        expect.objectContaining({
          _tag: "ParseFailureError",
          kind: "truncated",
          failure: expect.objectContaining({
            kind: "truncated",
            format: "devicetree",
            offset: 0,
            field: "header",
            extent: { availableBytes, requiredBytes },
          }),
        }),
      );
    },
  );
  it("reports a file ending before the declared totalsize as truncated", () => {
    const full = devicetreeFixture();
    expect(() => parse(full.subarray(0, full.length - 16))).toThrow(
      expect.objectContaining({
        _tag: "ParseFailureError",
        kind: "truncated",
        failure: expect.objectContaining({
          kind: "truncated",
          format: "devicetree",
          offset: 0,
          field: "totalsize",
          extent: {
            availableBytes: full.length - 16,
            requiredBytes: full.length,
          },
        }),
      }),
    );
  });
  it.each([16, 17])(
    "checks padding and required closing tokens before the v%s property limit",
    (version) => {
      const valid = devicetreeFixture(
        {
          name: "",
          properties: { first: Buffer.from([0]), second: Buffer.from([1]) },
        },
        version,
      );
      expect(() => parse(valid, { max_properties: 1 })).toThrow(
        "max_properties",
      );
      expect(
        parse(valid, { max_properties: 2 }).nodes[0]?.properties,
      ).toHaveLength(2);

      const structureEnd = valid.readUInt32BE(12);
      for (const removed of [4, 11]) {
        const end = structureEnd - removed;
        const truncated = Buffer.concat([
          valid.subarray(0, end),
          valid.subarray(structureEnd),
        ]);
        truncated.writeUInt32BE(truncated.length, 4);
        truncated.writeUInt32BE(end, 12);
        if (version === 17)
          truncated.writeUInt32BE(end - valid.readUInt32BE(8), 36);
        expect(() => parse(truncated, { max_properties: 1 })).toThrow(
          "Truncated FDT structure token or property",
        );
      }
    },
  );

  it("bounds depth, nodes and properties", () => {
    let root: FixtureNode = { name: "leaf" };
    for (let i = 0; i < 10; i++) root = { name: `n${i}`, children: [root] };
    expect(() =>
      parse(devicetreeFixture({ name: "", children: [root] }), {
        max_depth: 4,
      }),
    ).toThrow("max_depth");
    expect(() => parse(devicetreeFixture(), { max_nodes: 2 })).toThrow(
      "max_nodes",
    );
    expect(() => parse(devicetreeFixture(), { max_properties: 2 })).toThrow(
      "max_properties",
    );
  });
  it("bounds raw previews and preserves ambiguous values", () => {
    const report = parse(
      devicetreeFixture({
        name: "",
        properties: { opaque: Buffer.alloc(500), model: cells(1) },
      }),
    );
    expect(report.nodes[0]?.properties[0]).toMatchObject({
      bytes: 500,
      truncated: true,
      hex: "00".repeat(256),
    });
    expect(report.summary.model).toBeNull();
  });
});
it("keeps multi-cell addresses exact and supports zero size cells", () => {
  const r = parse(
    devicetreeFixture({
      name: "",
      properties: { "#address-cells": cells(2), "#size-cells": cells(0) },
      children: [
        { name: "device", properties: { reg: cells(0xfedcba98, 0x76543210) } },
      ],
    }),
  );
  expect(r.nodes[1]?.properties[0]?.derived.reg).toEqual([
    { address: "0xfedcba9876543210", size: null },
  ]);
});
it("does not guess malformed reg tuples or duplicate phandle targets", () => {
  const r = parseTreeWithChildren([
    { name: "a", properties: { phandle: cells(1), reg: cells(1) } },
    {
      name: "b",
      properties: { phandle: cells(1), "interrupt-parent": cells(1) },
    },
  ]);
  expect(r.references[0]?.target).toBeNull();
  expect(
    r.nodes[1]?.properties.find((p) => p.name === "reg")?.derived.reg,
  ).toBeNull();
  expect(r.limitations.some((s) => s.includes("reg at /a"))).toBe(true);
});
it("leaves conflicting phandle declarations unresolved", () => {
  const r = parseTreeWithChildren([
    {
      name: "same",
      properties: { phandle: cells(3), "linux,phandle": cells(3) },
    },
    {
      name: "split",
      properties: { phandle: cells(1), "linux,phandle": cells(2) },
    },
    {
      name: "consumer",
      properties: {
        "interrupt-parent": cells(1),
        "msi-parent": cells(2),
        "remote-endpoint": cells(3),
      },
    },
  ]);
  expect(r.references.map((ref) => [ref.phandle, ref.target])).toEqual([
    [1, null],
    [2, null],
    [3, "/same"],
  ]);
  expect(r.limitations.filter((s) => s.includes("conflicts"))).toEqual([
    expect.stringMatching(
      /\/split.*conflicts.*linux,phandle.*0x1.*0x2.*unresolved/iu,
    ),
  ]);
});
it.each([
  ["short", Buffer.from([0, 0])],
  ["multiple cells", cells(1, 2)],
])(
  "does not use a legacy phandle when the canonical value is %s",
  (_name, canonical) => {
    const r = parseTreeWithChildren([
      {
        name: "target",
        properties: { phandle: canonical, "linux,phandle": cells(3) },
      },
      { name: "consumer", properties: { "interrupt-parent": cells(3) } },
    ]);
    expect(r.references).toMatchObject([
      { source: "/consumer", phandle: 3, target: null },
    ]);
    expect(r.nodes[1]?.properties[0]).toMatchObject({
      name: "phandle",
      bytes: canonical.length,
      hex: canonical.toString("hex"),
      derived: { cells: null },
    });
    expect(r.limitations).toContainEqual(
      expect.stringMatching(
        /phandle.*\/target.*not a single cell.*unresolved/iu,
      ),
    );
  },
);
it.each([
  ["empty", Buffer.alloc(0)],
  ["short", Buffer.from([0, 0])],
  ["multiple cells", cells(1, 2)],
])(
  "reports a malformed linux,phandle (%s) and keeps canonical phandle unresolved",
  (_name, legacy) => {
    const r = parseTreeWithChildren([
      {
        name: "target",
        properties: { phandle: cells(3), "linux,phandle": legacy },
      },
      {
        name: "legacy_only",
        properties: { "linux,phandle": legacy },
      },
      { name: "consumer", properties: { "interrupt-parent": cells(3) } },
    ]);
    expect(r.references).toMatchObject([
      { source: "/consumer", phandle: 3, target: null },
    ]);
    expect(r.nodes[1]?.properties[1]).toMatchObject({
      name: "linux,phandle",
      bytes: legacy.length,
      hex: legacy.toString("hex"),
      derived: { cells: null },
    });
    expect(r.limitations).toContainEqual(
      expect.stringMatching(
        /linux,phandle.*\/target.*not a single cell.*unresolved/iu,
      ),
    );
    expect(r.limitations).toContainEqual(
      expect.stringMatching(
        /linux,phandle.*\/legacy_only.*not a single cell.*unresolved/iu,
      ),
    );
  },
);
it("reports both limitations when phandle and linux,phandle are both malformed", () => {
  const r = parseTreeWithChildren([
    {
      name: "both_bad",
      properties: {
        phandle: Buffer.from([0, 1]),
        "linux,phandle": cells(1, 2),
      },
    },
  ]);
  expect(r.limitations).toContainEqual(
    expect.stringMatching(
      /^phandle at \/both_bad is not a single cell; this node's reference identity remains unresolved\.$/u,
    ),
  );
  expect(r.limitations).toContainEqual(
    expect.stringMatching(
      /^linux,phandle at \/both_bad is not a single cell; this node's reference identity remains unresolved\.$/u,
    ),
  );
});
it("resolves a legacy phandle only when the canonical property is absent", () => {
  const r = parseTreeWithChildren([
    { name: "legacy", properties: { "linux,phandle": cells(3) } },
    { name: "canonical", properties: { phandle: cells(4) } },
    {
      name: "consumer",
      properties: {
        "interrupt-parent": cells(3),
        "remote-endpoint": cells(4),
      },
    },
  ]);
  expect(r.references.map((ref) => [ref.phandle, ref.target])).toEqual([
    [3, "/legacy"],
    [4, "/canonical"],
  ]);
});
it("rejects unterminated reservations and unknown tokens", () => {
  const reservation = devicetreeFixture();
  reservation.fill(1, 56, 72);
  expect(() => parse(reservation)).toThrow("reservation");
  const token = devicetreeFixture();
  token.writeUInt32BE(0x12345678, 72);
  expect(() => parse(token)).toThrow("Unknown FDT token");
});
it.each([
  [16, 0],
  [16, 44],
  [16, 56],
  [16, 60],
  [16, 72],
  [17, 0],
  [17, 44],
  [17, 56],
  [17, 60],
  [17, 72],
] as const)(
  "accepts a v%s empty strings block at offset %s",
  (version, offset) => {
    const bytes = emptyStringsAtReservationBoundaryFixture(version);
    bytes.writeUInt32BE(offset, 12);
    expect(parse(bytes)).toMatchObject({
      header: { off_dt_strings: offset, size_dt_strings: 0 },
      nodes: [{ path: "/" }],
      reservations: [],
      coverage: { status: "complete" },
    });
  },
);
it.each([16, 17] as const)(
  "rejects an empty strings offset beyond totalsize in v%s",
  (version) => {
    const bytes = emptyStringsAtReservationBoundaryFixture(version);
    bytes.writeUInt32BE(bytes.length + 1, 12);
    expect(() => parse(bytes)).toThrow("FDT block outside totalsize");
  },
);
it("counts nonzero structure padding after names and property values", () => {
  const bytes = devicetreeFixture({
    name: "",
    properties: { model: Buffer.from([0x78, 0]) },
    children: [{ name: "a" }],
  });
  const clean = parse(bytes);
  expect(clean.limitations.join("\n")).not.toContain("structure padding");
  const start = bytes.readUInt32BE(8);
  bytes[start + 22] = 1;
  bytes[start + 30] = 0x63;
  const padded = parse(bytes);
  expect(padded.limitations).toContain(
    `FDT structure padding contains 2 nonzero bytes. The first is at file offset ${String(start + 22)}.`,
  );
  expect({ ...padded, limitations: [], artifact: clean.artifact }).toEqual({
    ...clean,
    limitations: [],
  });
});

it.each([
  {
    name: "a node path repeated later",
    change: ({ nodes, coverage }: Devicetree) => {
      nodes.push({ ...nodes[1]!, properties: [] });
      coverage.examined_nodes = nodes.length;
    },
    path: ({ nodes }: Devicetree) => ["nodes", nodes.length, "path"],
    message: "Duplicate Devicetree node path.",
  },
  {
    name: "a property outside the declared extent",
    change: ({ nodes, header }: Devicetree) => {
      nodes[0]!.properties[0]!.offset = header.totalsize;
    },
    path: () => ["nodes", 0, "properties", 0, "offset"],
    message: "The property range exceeds the declared Devicetree extent.",
  },
  {
    name: "an examined node count that disagrees with the nodes",
    change: ({ coverage }: Devicetree) => {
      coverage.examined_nodes++;
    },
    path: () => ["coverage", "examined_nodes"],
    message: "Examined node count disagrees with the listed nodes.",
  },
  {
    name: "a negative derived cell",
    change: ({ nodes }: Devicetree) => {
      nodes[0]!.properties[0]!.derived.cells = [-1];
    },
    path: () => ["nodes", 0, "properties", 0, "derived", "cells", 0],
  },
  {
    name: "a missing reference collection",
    change: (report: Devicetree) => {
      Reflect.deleteProperty(report, "references");
    },
    path: () => ["references"],
  },
  {
    name: "a non-array property collection",
    change: ({ nodes }: Devicetree) => {
      Object.assign(nodes[0]!, { properties: {} });
    },
    path: () => ["nodes", 0, "properties"],
  },
])("rejects a report with $name", ({ change, path, message }) => {
  const report = devicetreeSchema.parse(parse(devicetreeFixture()));
  const changed = structuredClone(report);
  change(changed);
  const issue = {
    path: path(report),
    ...(message === undefined ? {} : { message }),
  };
  const schemaIssues = devicetreeSchema.safeParse(changed).error?.issues;
  expect(schemaIssues).toMatchObject([issue]);
  expect(
    completeSteps(
      readDevicetreeSummary({
        evidenceId: "test-devicetree",
        operation: "inspect_devicetree",
        predicateType: "test-devicetree",
        normalizedResult: changed,
        limitations: [],
      }),
    ),
  ).toMatchObject({
    ok: false,
    error: {
      cause: { issues: schemaIssues },
    },
  });
});

it("reads a later version only when it is backwards compatible with v17", () => {
  const bytes = devicetreeFixture(undefined, 18);
  expect(parse(bytes)).toMatchObject({
    header: {
      version: 18,
      last_comp_version: 16,
      size_dt_struct: bytes.readUInt32BE(36),
    },
    summary: { model: "Test board" },
  });
  expect(() => parse(devicetreeFixture(undefined, 18, 18))).toThrow(
    "FDT version 18 with last_comp_version 18 is unsupported",
  );
});
it("bounds expansion of repeated paths before allocation", () => {
  const longName = "a".repeat(4096);
  let node: FixtureNode = { name: longName };
  for (let i = 0; i < 100; i++) node = { name: longName, children: [node] };
  expect(() =>
    parse(devicetreeFixture({ name: "", children: [node] }), {
      max_depth: 256,
    }),
  ).toThrow("max_decoded_bytes");
});
it.each(["compatible", "status"])(
  "bounds NUL-heavy %s string-list expansion",
  (name) => {
    const bytes = devicetreeFixture({
      name: "",
      properties: { [name]: Buffer.alloc(6 * 1024 * 1024) },
    });
    expect(() => parse(bytes, { max_file_bytes: 16777216 })).toThrow(
      devicetreeLimitFailure(
        "max_decoded_bytes",
        DEVICETREE_READ_BUDGETS.max_decoded_bytes.default_value,
      ),
    );
  },
);
it("accounts for string values serialized again in the summary", () => {
  const value = Buffer.alloc(6 * 1024 * 1024, 0x22);
  value[value.length - 1] = 0;
  const child = { name: "device", properties: { compatible: value } };
  const report = parse(devicetreeFixture({ name: "", children: [child] }), {
    max_file_bytes: 16777216,
  });
  expect(report.nodes[1]?.properties[0]?.derived.strings?.[0]?.length).toBe(
    value.length - 1,
  );
  expect(() =>
    parse(devicetreeFixture({ ...child, name: "" }), {
      max_file_bytes: 16777216,
    }),
  ).toThrow(
    devicetreeLimitFailure(
      "max_decoded_bytes",
      DEVICETREE_READ_BUDGETS.max_decoded_bytes.default_value,
    ),
  );
  expect(() =>
    parse(devicetreeFixture({ ...child, name: "" }), {
      max_file_bytes: 16777216,
      max_decoded_bytes: 64 * 1024 * 1024,
    }),
  ).not.toThrow();
});
it("rejects duplicate property-free sibling paths", () => {
  const bytes = devicetreeFixture({
    name: "",
    children: [{ name: "empty" }, { name: "empty" }],
  });
  expect(() => parse(bytes)).toThrow("Duplicate FDT node path");
});

it("retains undecodable alias identities and labels the summary derived", () => {
  const report = parseTreeWithChildren([
    {
      name: "aliases",
      properties: { serial0: Buffer.from("unterminated") },
    },
  ]);
  expect(report.summary).toMatchObject({
    confidence: "derived",
    aliases: [{ name: "serial0", path: null }],
  });
});
it("bounds repeated reference paths before Evidence serialization", () => {
  const bytes = devicetreeFixture({
    name: "",
    children: [
      { name: "target".repeat(1400), properties: { phandle: cells(1) } },
      ...Array.from({ length: 2000 }, (_, i) => ({
        name: `consumer${i}`,
        properties: { "interrupt-parent": cells(1) },
      })),
    ],
  });
  expect(bytes.length).toBeLessThan(100_000);
  expect(() => parse(bytes)).toThrow("max_decoded_bytes");
});

it("names a phandle two nodes declare, instead of resolving it silently", () => {
  const report = parse(
    devicetreeFixture({
      name: "",
      properties: {
        compatible: cells(1),
        "#address-cells": cells(1),
        "#size-cells": cells(1),
      },
      children: [
        { name: "a@0", properties: { reg: cells(0, 1), phandle: cells(7) } },
        { name: "b@1", properties: { reg: cells(1, 1), phandle: cells(7) } },
        {
          name: "consumer",
          properties: { "interrupt-parent": cells(7) },
        },
      ],
    }),
  );
  expect(report.references).toMatchObject([{ phandle: 7, target: null }]);
  expect(
    report.limitations.filter((line) => line.includes("is declared by both")),
  ).toEqual([
    "phandle 0x7 is declared by both /a@0 and /b@1; references to it are unresolved.",
  ]);
});

it("charges the first claimant's path to the decoded byte budget", () => {
  const firstNode = `a@${"0".repeat(1000)}`;
  const fixture = (secondHandle: number) =>
    devicetreeFixture({
      name: "",
      children: [
        { name: firstNode, properties: { phandle: cells(7) } },
        { name: "b@1", properties: { phandle: cells(secondHandle) } },
      ],
    });
  const control = fixture(8);
  const duplicate = fixture(7);
  const budget = DEVICETREE_READ_BUDGETS.max_decoded_bytes;
  let minimum: number = budget.minimum;
  let maximum: number = budget.default_value;
  while (minimum < maximum) {
    const limit = Math.floor((minimum + maximum) / 2);
    try {
      parse(control, { max_decoded_bytes: limit });
      maximum = limit;
    } catch (cause) {
      expect(cause).toMatchObject({
        message: expect.stringContaining("max_decoded_bytes"),
      });
      minimum = limit + 1;
    }
  }

  const limit = minimum + Buffer.byteLength(`/${firstNode}`) - 1;
  expect(
    parse(control, { max_decoded_bytes: limit }).limitations,
  ).not.toContainEqual(expect.stringContaining("is declared by both"));
  expect(() => parse(duplicate, { max_decoded_bytes: limit })).toThrow(
    devicetreeLimitFailure("max_decoded_bytes", limit),
  );
  expect(parse(duplicate).limitations).toContainEqual(
    expect.stringContaining(`both /${firstNode} and /b@1`),
  );
});

const propertyAt = (report: Devicetree, path: string, name: string) =>
  report.nodes
    .find((node) => node.path === path)
    ?.properties.find((property) => property.name === name);

const CAPABILITY_NOTES = 2;

const coverageReport = (
  addressCells: number,
  deviceProperties: () => NonNullable<FixtureNode["properties"]>,
) =>
  devicetreeSchema.parse(
    parse(
      devicetreeFixture({
        name: "",
        properties: {
          compatible: dtString("test,board"),
          "#address-cells": cells(addressCells),
          "#size-cells": cells(1),
        },
        children: [{ name: "dev@1000", properties: deviceProperties() }],
      }),
    ),
  );

it("reports partial coverage when a reg property was not decoded", () => {
  const report = coverageReport(5, () => ({ reg: cells(0, 1) }));
  expect(propertyAt(report, "/dev@1000", "reg")?.derived.reg).toBeNull();
  expect(report.coverage).toEqual({
    status: "partial",
    examined_nodes: 2,
    examined_properties: 4,
  });
  expect(report.limitations).toHaveLength(CAPABILITY_NOTES + 1);
});

it("keeps complete coverage when nothing was left undecoded", () => {
  const report = coverageReport(1, () => ({ reg: cells(0, 1) }));
  expect(propertyAt(report, "/dev@1000", "reg")?.derived.reg).toEqual([
    { address: "0x0", size: "0x1" },
  ]);
  expect(report.coverage).toEqual({
    status: "complete",
    examined_nodes: 2,
    examined_properties: 4,
  });
  expect(report.limitations).toHaveLength(CAPABILITY_NOTES);
});

it.each([
  ["interrupt-parent", cells(7, 8)],
  ["remote-endpoint", Buffer.from([0, 7])],
  ["interrupt-parent", Buffer.alloc(0)],
])("reports partial coverage for an undecoded %s (%j)", (name, raw) => {
  const report = parseTreeWithChildren([
    { name: "provider", properties: { phandle: cells(7) } },
    { name: "consumer", properties: { [name]: raw, "msi-parent": cells(7) } },
  ]);
  expect(propertyAt(report, "/consumer", name)).toMatchObject({
    bytes: raw.length,
    hex: raw.toString("hex"),
    derived: { cells: null },
  });
  expect(report.references).toMatchObject([
    { property: "msi-parent", phandle: 7, target: "/provider" },
  ]);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations).toContainEqual(
    expect.stringContaining(`${name} at /consumer is not a single cell`),
  );
});

it("keeps multi-cell MSI specifiers and alias paths out of single-phandle diagnostics", () => {
  const report = parseTreeWithChildren([
    {
      name: "aliases",
      properties: {
        "interrupt-parent": dtString("/provider"),
        "remote-endpoint": dtString("/ep"),
      },
    },
    {
      name: "provider",
      properties: { phandle: cells(7), "#msi-cells": cells(1) },
    },
    { name: "ep" },
    { name: "consumer", properties: { "msi-parent": cells(7, 8) } },
  ]);
  expect(report.summary.aliases).toEqual([
    { name: "interrupt-parent", path: "/provider" },
    { name: "remote-endpoint", path: "/ep" },
  ]);
  expect(propertyAt(report, "/aliases", "remote-endpoint")).toMatchObject({
    hex: dtString("/ep").toString("hex"),
    derived: { strings: ["/ep"], cells: null },
  });
  expect(report.references).toEqual([]);
  expect(report.coverage.status).toBe("complete");
  expect(report.limitations).toHaveLength(CAPABILITY_NOTES);
});

it("does not treat overlay metadata as references", () => {
  const report = parseTreeWithChildren([
    { name: "__symbols__", properties: { "remote-endpoint": dtString("/ep") } },
    {
      name: "__fixups__",
      properties: {
        "interrupt-parent": dtString("/consumer:interrupt-parent:0"),
      },
    },
    {
      name: "__local_fixups__",
      children: [
        {
          name: "consumer",
          properties: {
            "interrupt-parent": cells(0),
            "remote-endpoint": cells(0, 4),
          },
        },
      ],
    },
  ]);
  expect(propertyAt(report, "/__symbols__", "remote-endpoint")).toMatchObject({
    hex: dtString("/ep").toString("hex"),
    derived: { cells: null },
  });
  expect(
    propertyAt(report, "/__local_fixups__/consumer", "interrupt-parent"),
  ).toMatchObject({ hex: "00000000", derived: { cells: null } });
  expect(report.references).toEqual([]);
  expect(report.coverage.status).toBe("complete");
});

it("reports partial coverage when a phandle is not a single cell", () => {
  const report = coverageReport(1, () => ({
    reg: cells(0, 1),
    phandle: cells(1, 2),
  }));
  expect(propertyAt(report, "/dev@1000", "phandle")?.derived.cells).toBeNull();
  expect(propertyAt(report, "/dev@1000", "reg")?.derived.reg).toEqual([
    { address: "0x0", size: "0x1" },
  ]);
  expect(report.coverage).toEqual({
    status: "partial",
    examined_nodes: 2,
    examined_properties: 5,
  });
  expect(report.limitations).toHaveLength(CAPABILITY_NOTES + 1);
});

it("reports partial coverage when phandle and linux,phandle disagree", () => {
  const report = coverageReport(1, () => ({
    reg: cells(0, 1),
    phandle: cells(7),
    "linux,phandle": cells(9),
  }));
  expect(propertyAt(report, "/dev@1000", "phandle")?.derived.cells).toEqual([
    7,
  ]);
  expect(
    propertyAt(report, "/dev@1000", "linux,phandle")?.derived.cells,
  ).toEqual([9]);
  expect(report.coverage).toEqual({
    status: "partial",
    examined_nodes: 2,
    examined_properties: 6,
  });
  expect(report.limitations).toHaveLength(CAPABILITY_NOTES + 1);
});

it("discloses unexamined trailing bytes beyond the declared totalsize", () => {
  const base = devicetreeFixture(undefined, 17);
  const padded = Buffer.concat([base, Buffer.alloc(4096, 0xab)]);
  const report = devicetreeSchema.parse(parse(padded));
  expect(report.coverage.status).toBe("partial");
  expect(report.coverage.trailing_bytes).toBe(4096);
  expect(report.limitations).toHaveLength(CAPABILITY_NOTES + 1);
  expect(report.coverage.examined_nodes).toBe(
    devicetreeSchema.parse(parse(base)).coverage.examined_nodes,
  );
  expect(report.limitations).toContainEqual(
    expect.stringContaining(
      `The FDT header declares totalsize ${String(report.header.totalsize)}; 4096 trailing bytes were not examined.`,
    ),
  );
  expect(report.summary.compatible).toEqual(
    devicetreeSchema.parse(parse(base)).summary.compatible,
  );
});

it("keeps complete coverage when the artifact ends at the declared totalsize", () => {
  const report = devicetreeSchema.parse(
    parse(devicetreeFixture(undefined, 17)),
  );
  expect(report.coverage.status).toBe("complete");
  expect(report.coverage.trailing_bytes).toBeUndefined();
});

const spacedDevicetree = (
  version: number,
  fill: Partial<Record<"reservations" | "structure" | "strings", string>>,
): Buffer => {
  const base = devicetreeFixture(undefined, version);
  const structure = base.readUInt32BE(8);
  const strings = base.readUInt32BE(12);
  const slack = (text = "") => {
    const bytes = Buffer.alloc(16);
    bytes.write(text, 5);
    return bytes;
  };
  const spaced = Buffer.concat([
    base.subarray(0, structure),
    slack(fill.reservations),
    base.subarray(structure, strings),
    slack(fill.structure),
    base.subarray(strings),
    slack(fill.strings),
  ]);
  spaced.writeUInt32BE(spaced.length, 4);
  spaced.writeUInt32BE(structure + 16, 8);
  spaced.writeUInt32BE(strings + 32, 12);
  return spaced;
};

it.each([16, 17])(
  "accounts for v%i bytes inside totalsize that no block holds",
  (version) => {
    const zeroed = devicetreeSchema.parse(parse(spacedDevicetree(version, {})));
    expect(zeroed.coverage.status).toBe("complete");
    expect(zeroed.limitations).toHaveLength(CAPABILITY_NOTES);

    const { off_dt_struct, off_dt_strings, totalsize } = zeroed.header;
    for (const [fill, count, first] of [
      [{ reservations: "HIDE" }, "4 nonzero bytes", off_dt_struct - 11],
      [{ structure: "HIDE" }, "4 nonzero bytes", off_dt_strings - 11],
      [{ strings: "H" }, "1 nonzero byte", totalsize - 11],
      [
        { reservations: "A", structure: "B", strings: "C" },
        "3 nonzero bytes",
        off_dt_struct - 11,
      ],
    ] as const) {
      const report = devicetreeSchema.parse(
        parse(spacedDevicetree(version, fill)),
      );
      expect(report.nodes).toEqual(zeroed.nodes);
      expect(report.coverage.status).toBe("partial");
      expect(report.limitations).toHaveLength(CAPABILITY_NOTES + 1);
      expect(report.limitations[0]).toMatch(
        new RegExp(
          `^${count} inside the FDT totalsize belongs? to no FDT block .* The first is at file offset ${String(first)}\\.$`,
          "u",
        ),
      );
    }
  },
);

it("yields while counting unassigned bytes and keeps absolute offsets across chunks", () => {
  const base = devicetreeFixture();
  const structure = base.readUInt32BE(8);
  const gap = Buffer.alloc(160 * 1024);
  const first = 70 * 1024;
  gap[first] = 1;
  gap[140 * 1024] = 1;
  const bytes = Buffer.concat([
    base.subarray(0, structure),
    gap,
    base.subarray(structure),
  ]);
  bytes.writeUInt32BE(bytes.length, 4);
  bytes.writeUInt32BE(structure + gap.length, 8);
  bytes.writeUInt32BE(base.readUInt32BE(12) + gap.length, 12);

  const path = "/board.dtb";
  const steps = parseDevicetreeSteps(
    bytes,
    {
      path,
      bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    },
    inspectDevicetreeInputSchema.parse({ path }),
  );
  expect(steps.next().done).toBe(false);
  const { report } = completeSteps(steps);
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations[0]).toContain(
    `2 nonzero bytes inside the FDT totalsize belong to no FDT block and were not decoded. The first is at file offset ${String(structure + first)}.`,
  );
});

it("reports a nonzero byte between the v16 header and its reservation block", () => {
  const bytes = devicetreeFixture(undefined, 16);
  bytes[39] = 1;
  const report = devicetreeSchema.parse(parse(bytes));
  expect(report.coverage.status).toBe("partial");
  expect(report.limitations[0]).toContain("The first is at file offset 39.");
});
