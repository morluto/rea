import { AnalysisTargetFailureError } from "../domain/analysisErrorCore.js";
import { deflateSync } from "node:zlib";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { peResourceFixture } from "../domain/pe/peResources.fixture.js";
import { findEmbeddedRsrcContainers } from "./LabviewPeContainer.js";
import { LABVIEW_DECODE_ALLOWANCES, parseLabviewRsrc } from "./LabviewRsrc.js";
import {
  LabviewArtifactProvider,
  labviewReadDialect,
  decodeOmissionLimitations,
} from "./LabviewArtifactProvider.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  buildLabviewRsrc,
  labviewContainer,
  labviewVersionSection,
  labviewZlibSection,
} from "../../tests/fixtures/labview/rsrc.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";

const singleBlockRsrc = (
  ident: string,
  sections: readonly Buffer[],
  names?: readonly string[],
): Buffer => buildLabviewRsrc([{ ident, sections }], names);

describe("parseLabviewRsrc", () => {
  it("inventories blocks and section codings from one container", () => {
    const parsed = parseLabviewRsrc(labviewContainer());
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value).toMatchObject({
      formatVersion: 3,
      fileType: "LVAR",
      creator: "LBVW",
      dataOffset: 32,
      labviewVersion: "11.0",
      blockDiagram: "absent",
      frontPanel: "absent",
    });
    const dfds = parsed.value.blocks.find(
      ({ identifier }) => identifier === "DFDS",
    );
    expect(
      dfds?.sections.map(({ coding, decodedBytes }) => ({
        coding,
        decodedBytes,
      })),
    ).toEqual([
      { coding: "zlib", decodedBytes: 5 },
      { coding: "none", decodedBytes: null },
    ]);
    expect(dfds?.sections[1]?.storedBytes).toBe(4);
  });

  it("locates an RSRC container stored as a PE resource", () => {
    const bytes = peResourceFixture(true, [
      { type: 10, name: 1, language: 1033, payload: labviewContainer() },
    ]).bytes;
    const scan = findEmbeddedRsrcContainers(bytes);
    if (!scan.ok) throw scan.failure;
    expect(scan.containers).toHaveLength(1);
    expect(scan.containers[0]?.bytes.equals(labviewContainer())).toBe(true);
  });

  it("reads the version from a zlib-coded vers section", () => {
    const record = labviewVersionSection("11.0");
    const parsed = parseLabviewRsrc(
      singleBlockRsrc("vers", [labviewZlibSection(record)]),
    );
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blocks[0]?.sections[0]).toMatchObject({
      coding: "zlib",
      decodedBytes: record.length,
    });
    expect(parsed.value.labviewVersion).toBe("11.0");
    expect(parsed.value.versionCoverage).toBe("observed");
  });

  it("ignores an RSRC payload outside the RCDATA resource type", () => {
    const bytes = peResourceFixture(true, [
      { type: 11, name: 1, language: 1033, payload: labviewContainer() },
    ]).bytes;
    const scan = findEmbeddedRsrcContainers(bytes);
    if (!scan.ok) throw scan.failure;
    expect(scan.containers).toHaveLength(0);
  });

  it.each([
    [11, 0],
    [10, 1],
  ])(
    "filters a root type-%i leaf by its resource type before reading it",
    (type, expected) => {
      const fixture = peResourceFixture(true, [
        { type, name: 1, language: 1033, payload: labviewContainer() },
      ]);
      const rootEntry = fixture.entryOffsets[0]!;
      const root = fixture.directoryOffsets[0]!;
      fixture.bytes.writeUInt32LE(
        fixture.dataOffsets[0]! - root,
        rootEntry + 4,
      );
      const scan = findEmbeddedRsrcContainers(fixture.bytes);
      if (!scan.ok) throw scan.failure;
      expect(scan.containers).toHaveLength(expected);
    },
  );

  it("reports the fixed decode allowance in the public limitations", async () => {
    const stored = Buffer.concat([
      Buffer.from([0x04, 0x00, 0x00, 0x01]),
      deflateSync(Buffer.from("x")),
    ]);
    const root = await createTestTempDirectory("rea-labview-allowance-");
    const path = join(root, "fixture.vi");
    await writeFile(path, singleBlockRsrc("DFDS", [stored]));
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    await provider.close();
    if (!result.ok) throw result.error;
    const parsed = parseLabviewRsrc(await readFile(path));
    if (!parsed.ok) throw parsed.failure;
    expect(parsed.value.decodeOmissions).toEqual({ decoded_allowance: 1 });
    const [guidance] = decodeOmissionLimitations(parsed.value.decodeOmissions);
    expect(guidance).toContain(
      String(LABVIEW_DECODE_ALLOWANCES.decoded_allowance),
    );
    expect(result.value.limitations).toContain(guidance);
  });

  it("does not call an unreadable RCDATA branch an absent container", async () => {
    const fixture = peResourceFixture(true, [
      { type: 10, name: 1, language: 1033, payload: labviewContainer() },
    ]);
    fixture.bytes.writeUInt32LE(0xfffffff0, fixture.entryOffsets[0]! + 4);
    const scan = findEmbeddedRsrcContainers(fixture.bytes);
    if (!scan.ok) throw scan.failure;
    expect(scan).toMatchObject({ containers: [], complete: false });
    const root = await createTestTempDirectory("rea-labview-pe-unread-");
    const path = join(root, "fixture.exe");
    await writeFile(path, fixture.bytes);
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    await provider.close();
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(JSON.stringify(result.error)).toContain(
      "part of the PE resource tree could not be read",
    );
  });

  it("treats a declared resource root shorter than one directory as unread", () => {
    const fixture = peResourceFixture(true, [
      { type: 10, name: 1, language: 1033, payload: labviewContainer() },
    ]);
    const rva = fixture.bytes.readUInt32LE(fixture.directoryAt);
    const virtualSize = fixture.bytes.readUInt32LE(fixture.sectionAt + 8);
    fixture.bytes.writeUInt32LE(rva + virtualSize - 8, fixture.directoryAt);
    const scan = findEmbeddedRsrcContainers(fixture.bytes);
    if (!scan.ok) throw scan.failure;
    expect(scan).toMatchObject({ containers: [], complete: false });
  });

  it("frames directory rows before the entry allowance", () => {
    const fixture = peResourceFixture(true, [
      { type: 10, name: 1, language: 1033, payload: labviewContainer() },
    ]);
    fixture.bytes.writeUInt16LE(5000, fixture.directoryOffsets[0]! + 14);
    const scan = findEmbeddedRsrcContainers(fixture.bytes);
    if (!scan.ok) throw scan.failure;
    expect(scan).toMatchObject({ containers: [], complete: false });
  });

  it("keeps a fully framed directory over its entry allowance a capacity refusal", () => {
    const fixture = peResourceFixture(
      true,
      Array.from({ length: 4097 }, (_, index) => ({ type: 1000 + index })),
      262_144,
    );
    const scan = findEmbeddedRsrcContainers(fixture.bytes);
    expect(scan.ok).toBe(false);
    if (scan.ok) return;
    expect(scan.failure.failure).toMatchObject({
      kind: "limit",
      limit: {
        name: "pe_resource_directory_entries",
        maximum: 4096,
        required: 4097,
      },
    });
  });

  it("reports where an embedded container starts in the selected file", async () => {
    const bytes = peResourceFixture(true, [
      { type: 10, name: 1, language: 1033, payload: labviewContainer() },
    ]).bytes;
    const root = await createTestTempDirectory("rea-labview-pe-offset-");
    const path = join(root, "fixture.exe");
    await writeFile(path, bytes);
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.container.kind).toBe("pe-rcdata-rsrc");
    expect(result.value.container.file_offset).toBeGreaterThan(0);
    expect(result.value.block_diagram).toBe("absent");
    expect(result.value.front_panel).toBe("absent");
    expect(
      bytes
        .subarray(
          result.value.container.file_offset,
          result.value.container.file_offset + 6,
        )
        .toString("latin1"),
    ).toBe("RSRC\r\n");
    await provider.close();
  });

  it("keeps each block's interpretation of shared stored bytes", () => {
    const container = buildLabviewRsrc([
      { ident: "DFDS", sections: [labviewZlibSection("hello")] },
      { ident: "LVzp", sections: [Buffer.from("ignored")] },
    ]);
    const infoOffset = container.readUInt32BE(16);
    const blockInfo = infoOffset + container.readUInt32BE(infoOffset + 44);
    const starts0 = container.readUInt32BE(blockInfo + 4 + 8);
    const starts1 = container.readUInt32BE(blockInfo + 4 + 12 + 8);
    const sharedOffset = container.readUInt32BE(blockInfo + starts0 + 12);
    container.writeUInt32BE(sharedOffset, blockInfo + starts1 + 12);
    const parsed = parseLabviewRsrc(container);
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blocks[0]?.sections[0]?.coding).toBe("zlib");
    expect(parsed.value.blocks[1]?.sections[0]?.coding).toBe("xor");
  });

  it("preserves a declared section index, including a negative one", () => {
    const container = labviewContainer();
    const infoOffset = container.readUInt32BE(16);
    const blockInfo = infoOffset + container.readUInt32BE(infoOffset + 44);
    const starts0 = container.readUInt32BE(blockInfo + 4 + 8);
    container.writeInt32BE(-1, blockInfo + starts0);
    const parsed = parseLabviewRsrc(container);
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blocks[0]?.sections[0]?.index).toBe(-1);
  });

  it("resolves section names against the shared name list", () => {
    const parsed = parseLabviewRsrc(
      buildLabviewRsrc(
        [
          { ident: "vers", sections: [labviewVersionSection()] },
          { ident: "DFDS", sections: [Buffer.from("x")] },
        ],
        ["shared"],
      ),
    );
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blocks.map((block) => block.sections[0]?.name)).toEqual(
      ["shared", "shared"],
    );
  });

  it("reads a name list that follows LabVIEW's declared list extent", () => {
    const name = "MDFBuildDevPartMerger_PopulateMsiDriverPackagesTable.vi";
    const container = singleBlockRsrc("LVSR", [Buffer.from("x")], [name]);
    const infoOffset = container.readUInt32BE(16);
    const infoBytes = container.readUInt32BE(20);
    container.writeUInt32BE(infoBytes - 1 - name.length, infoOffset + 48);
    const parsed = parseLabviewRsrc(container);
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blocks[0]?.sections[0]?.name).toBe(name);
  });

  it("accepts a list extent that runs past the resource payload", () => {
    const container = Buffer.from(labviewContainer());
    const infoOffset = container.readUInt32BE(16);
    container.writeUInt32BE(
      container.readUInt32BE(infoOffset + 48) + 1000,
      infoOffset + 48,
    );
    const parsed = parseLabviewRsrc(container);
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blocks.map(({ identifier }) => identifier)).toEqual([
      "vers",
      "DFDS",
    ]);
  });

  it("reports the XOR-coded program tree and retained heaps", () => {
    const parsed = parseLabviewRsrc(
      buildLabviewRsrc([
        { ident: "LVzp", sections: [Buffer.from("\x00\x00\x00\x01abc")] },
        { ident: "BDHc", sections: [Buffer.from("diagram")] },
        { ident: "FPHb", sections: [Buffer.from("panel")] },
      ]),
    );
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(parsed.value.blockDiagram).toBe("present");
    expect(parsed.value.frontPanel).toBe("present");
    expect(parsed.value.blocks[0]?.sections[0]).toMatchObject({
      coding: "xor",
      decodedBytes: null,
    });
  });

  it("reads plain blocks whose first bytes happen to form a zlib header as stored", () => {
    const libraries = Buffer.concat([
      Buffer.from([0, 0, 0, 2, 24]),
      Buffer.from("WebServiceImporter.lvlib"),
      Buffer.from([20]),
      Buffer.from("Error Handling.lvlib"),
    ]);
    const guid = Buffer.from("1757b6b4787dea17f771dc396a8a2c70", "hex");
    const picc = Buffer.from("00920902085b03a7087d038f", "hex");
    const parsed = parseLabviewRsrc(
      buildLabviewRsrc([
        { ident: "LIBN", sections: [libraries] },
        { ident: "RTSG", sections: [guid] },
        { ident: "PICC", sections: [picc] },
      ]),
    );
    if (!parsed.ok) throw new Error(parsed.failure.message);
    expect(
      parsed.value.blocks.map((block) => block.sections[0]?.coding),
    ).toEqual(["none", "none", "none"]);
    expect(parsed.value.decodeOmissions).toEqual({});
  });
});

const layoutOf = (container: Buffer) => {
  const info = container.readUInt32BE(16);
  const blockInfo = info + container.readUInt32BE(info + 44);
  return {
    info,
    blockInfo,
    headers: blockInfo + 4,
    starts: blockInfo + container.readUInt32BE(blockInfo + 12),
    listEnd: info + container.readUInt32BE(info + 48),
  };
};

interface Refusal {
  readonly name: string;
  readonly build?: () => Buffer;
  readonly change: (
    container: Buffer,
    at: ReturnType<typeof layoutOf>,
  ) => Record<string, unknown>;
}

it.each<Refusal>([
  {
    name: "an info range past the file",
    change: (container, { info }) => {
      const requiredBytes = container.readUInt32BE(20) + 10;
      container.writeUInt32BE(requiredBytes, 20);
      return {
        kind: "truncated",
        offset: info,
        field: "info offset",
        extent: { availableBytes: container.length - info, requiredBytes },
      };
    },
  },
  {
    name: "an info range over the fixed header",
    change: (container) => {
      container.writeUInt32BE(0, 16);
      container.writeUInt32BE(0, 28);
      return { kind: "malformed", offset: 16, field: "info offset" };
    },
  },
  {
    name: "a data range past the file that starts at the info range",
    change: (container, { info }) => {
      const availableBytes = container.length - info;
      container.writeUInt32BE(info, 24);
      container.writeUInt32BE(availableBytes + 1, 28);
      return {
        kind: "truncated",
        offset: info,
        field: "data offset",
        extent: { availableBytes, requiredBytes: availableBytes + 1 },
      };
    },
  },
  {
    name: "a data range over the fixed header",
    change: (container) => {
      container.writeUInt32BE(0, 24);
      container.writeUInt32BE(32 + container.readUInt32BE(28), 28);
      return {
        kind: "malformed",
        detail: "RSRC data section overlaps the fixed header",
        offset: 24,
        field: "data offset",
      };
    },
  },
  {
    name: "data and info ranges that overlap",
    change: (container, { info }) => {
      container.writeUInt32BE(info, 24);
      container.writeUInt32BE(container.readUInt32BE(20), 28);
      return {
        kind: "malformed",
        detail: "RSRC data and info sections overlap",
        offset: 24,
        field: "data offset",
      };
    },
  },
  {
    name: "a list that ends before its block count",
    change: (container, { info, blockInfo }) => {
      container.writeUInt32BE(3, info + 48);
      return {
        kind: "truncated",
        offset: blockInfo,
        field: "block count",
        extent: { availableBytes: 0, requiredBytes: 4 },
      };
    },
  },
  {
    name: "a list that ends inside its block count",
    change: (container, { info, blockInfo }) => {
      container.writeUInt32BE(54, info + 48);
      return {
        kind: "truncated",
        offset: blockInfo,
        field: "block count",
        extent: { availableBytes: 2, requiredBytes: 4 },
      };
    },
  },
  {
    name: "more block headers than the list holds",
    change: (container, { blockInfo, headers, listEnd }) => {
      container.writeUInt32BE(4999, blockInfo);
      return {
        kind: "truncated",
        offset: headers,
        field: "block headers",
        extent: { availableBytes: listEnd - headers, requiredBytes: 60_000 },
      };
    },
  },
  {
    name: "more section starts than the list holds",
    change: (container, { headers, starts, listEnd }) => {
      container.writeUInt32BE(4999, headers + 4);
      return {
        kind: "truncated",
        offset: starts,
        field: "LVSR",
        extent: { availableBytes: listEnd - starts, requiredBytes: 100_000 },
      };
    },
  },
  {
    name: "a list that ends inside a section start",
    build: () =>
      singleBlockRsrc(
        "LVSR",
        [Buffer.from("x")],
        ["MDFBuildDevPartMerger_PopulateMsiDriverPackagesTable.vi"],
      ),
    change: (container, { info, starts, listEnd }) => {
      container.writeUInt32BE(listEnd - info - 1, info + 48);
      return {
        kind: "truncated",
        offset: starts,
        field: "LVSR",
        extent: { availableBytes: 19, requiredBytes: 20 },
      };
    },
  },
  {
    name: "section starts over the block headers",
    change: (container, { headers }) => {
      container.writeUInt32BE(0, headers + 8);
      return {
        kind: "malformed",
        detail: "RSRC section-start table overlaps the block headers",
        offset: headers + 8,
        field: "LVSR",
      };
    },
  },
  {
    name: "more blocks than the allowance",
    build: () =>
      buildLabviewRsrc(
        Array.from({ length: 4097 }, () => ({
          ident: "DFDS",
          sections: [Buffer.from("x")],
        })),
      ),
    change: (_container, { blockInfo }) => ({
      kind: "limit",
      offset: blockInfo,
      limit: { name: "labview_rsrc_blocks", maximum: 4096, required: 4097 },
    }),
  },
  {
    name: "more sections in a block than the allowance",
    build: () =>
      singleBlockRsrc(
        "DFDS",
        Array.from({ length: 4097 }, () => Buffer.from("x")),
      ),
    change: (_container, { headers }) => ({
      kind: "limit",
      offset: headers + 4,
      field: "DFDS",
      limit: {
        name: "labview_rsrc_sections_per_block",
        maximum: 4096,
        required: 4097,
      },
    }),
  },
])(
  "refuses $name",
  ({
    build = () => singleBlockRsrc("LVSR", [Buffer.from("123456789")]),
    change,
  }) => {
    const container = build();
    const expected = change(container, layoutOf(container));
    const origin = 8192;
    const parsed = parseLabviewRsrc(container, origin);
    if (parsed.ok) throw new Error("Expected a refusal");
    expect(parsed.failure.failure).toEqual({
      format: "labview-rsrc",
      detail: expect.any(String),
      ...expected,
      offset: origin + Number(expected["offset"]),
    });
  },
);

it("reports a header cut short after its magic as truncated", () => {
  for (const availableBytes of [6, 15, 31])
    expect(
      parseLabviewRsrc(labviewContainer().subarray(0, availableBytes)),
    ).toMatchObject({
      ok: false,
      failure: {
        failure: {
          kind: "truncated",
          offset: 0,
          field: "header",
          extent: { availableBytes, requiredBytes: 32 },
        },
      },
    });
  expect(parseLabviewRsrc(Buffer.from("RSRC\r\r"))).toMatchObject({
    ok: false,
    failure: { failure: { kind: "malformed" } },
  });
});

const undecodableVersion = labviewZlibSection(labviewVersionSection("11.0"));
undecodableVersion.writeUInt32BE(undecodableVersion.readUInt32BE(0) + 1, 0);

it.each<
  [
    string,
    readonly Buffer[],
    {
      coding?: string;
      version: string | null;
      coverage: string;
      omissions?: Record<string, number>;
    },
  ]
>([
  [
    "an undecodable record",
    [undecodableVersion],
    { coding: "unknown", version: null, coverage: "unknown" },
  ],
  [
    "a preset-dictionary zlib record",
    [Buffer.from("0000000878bb123456780300", "hex")],
    {
      coding: "unknown",
      version: null,
      coverage: "unknown",
      omissions: { preset_dictionary: 1 },
    },
  ],
  [
    "a damaged record",
    [Buffer.alloc(8, 0xff)],
    { version: null, coverage: "unknown" },
  ],
  [
    "a minor nibble above 9",
    [Buffer.from("11a0800000000000", "hex")],
    { version: null, coverage: "unknown" },
  ],
  [
    "a major.minor with an unread build field",
    [Buffer.from("1100800a00000000", "hex")],
    { version: "11.0", coverage: "observed" },
  ],
  [
    "a damaged record before two valid ones",
    [
      Buffer.alloc(8, 0xff),
      labviewVersionSection("11.0"),
      labviewVersionSection("12.3"),
    ],
    { version: "11.0", coverage: "observed" },
  ],
])("reads the version from %s", (_name, sections, expected) => {
  const parsed = parseLabviewRsrc(singleBlockRsrc("vers", sections));
  if (!parsed.ok) throw new Error(parsed.failure.message);
  expect(parsed.value).toMatchObject({
    labviewVersion: expected.version,
    versionCoverage: expected.coverage,
  });
  if (expected.coding !== undefined)
    expect(parsed.value.blocks[0]?.sections[0]?.coding).toBe(expected.coding);
  if (expected.omissions !== undefined)
    expect(parsed.value.decodeOmissions).toEqual(expected.omissions);
});

it("reports the version absent without a vers record", () => {
  const parsed = parseLabviewRsrc(singleBlockRsrc("DFDS", [Buffer.from("x")]));
  if (!parsed.ok) throw new Error(parsed.failure.message);
  expect(parsed.value).toMatchObject({
    labviewVersion: null,
    versionCoverage: "absent",
  });
});

describe("LabviewArtifactProvider", () => {
  it("inspects a selected RSRC file and binds its identity", async () => {
    const root = await createTestTempDirectory("rea-labview-rsrc-");
    const path = join(root, "fixture.vi");
    const bytes = labviewContainer();
    await writeFile(path, bytes);
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.artifact).toMatchObject({ path, bytes: bytes.length });
    expect(result.value.artifact.sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(result.value.container).toMatchObject({
      kind: "rsrc",
      embedded_containers: 1,
    });
    expect(result.value.labview_version).toBe("11.0");
    await provider.close();
  });

  it("reports cancellation that arrives after the read starts", async () => {
    const root = await createTestTempDirectory("rea-labview-cancel-");
    const path = join(root, "fixture.vi");
    await writeFile(path, labviewContainer());
    const controller = new AbortController();
    const reason = { request: "cancel LabVIEW inspection" };
    const provider = new LabviewArtifactProvider();
    const pending = provider.inspect({ path }, { signal: controller.signal });
    controller.abort(reason);
    const result = await pending;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(projectAnalysisError(result.error).code).toBe("cancelled");
      expect(result.error.cause).toBe(reason);
    }
    await provider.close();
  });

  it("keeps heap presence unknown for a direct RSRC container", async () => {
    const root = await createTestTempDirectory("rea-labview-direct-");
    const path = join(root, "fixture.vi");
    await writeFile(path, labviewContainer());
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.block_diagram).toBe("unknown");
    expect(result.value.front_panel).toBe("unknown");
    expect(result.value.limitations.join(" ")).toContain(
      "cannot establish from its content",
    );
    await provider.close();
  });

  const refusalMessage = async (name: string, bytes: Buffer) => {
    const root = await createTestTempDirectory("rea-labview-refusal-");
    const path = join(root, name);
    await writeFile(path, bytes);
    const provider = new LabviewArtifactProvider();
    try {
      const result = await provider.inspect({ path });
      if (result.ok) throw new Error("expected a refusal");
      expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
      return projectAnalysisError(result.error);
    } finally {
      await provider.close();
    }
  };

  const mzWith = (signature: string, trailing = 0): Buffer => {
    const header = Buffer.alloc(64);
    header.write("MZ", 0, "latin1");
    header.writeUInt32LE(signature === "" ? 0 : 64, 60);
    return Buffer.concat([
      header,
      Buffer.from(signature, "latin1"),
      Buffer.alloc(trailing),
    ]);
  };

  it.each([
    ["text", Buffer.from("just some text, not an artifact")],
    ["a DOS MZ image without a Windows header", mzWith("")],
    ["an NE image", mzWith("NE", 60)],
    [
      "an MZ prefix too short to declare anything",
      Buffer.concat([Buffer.from("MZ"), Buffer.alloc(30)]),
    ],
  ])("refuses %s as not LabVIEW, not as an unreadable PE", async (_, bytes) => {
    const refusal = await refusalMessage("input.bin", bytes);
    expect(refusal.recovery).toBeUndefined();
    expect(refusal).toMatchObject({
      code: "unsupported_target",
      retry_class: "never",
      details: { failure_kind: "unrecognized", format: "labview" },
    });
  });

  it.each([1, 2, 3, 4, 5])(
    "reports an RSRC magic with %i observed bytes at EOF as truncated",
    async (availableBytes) => {
      const refusal = await refusalMessage(
        "cut.vi",
        Buffer.from("RSRC\r\n".slice(0, availableBytes), "latin1"),
      );
      expect(refusal).toMatchObject({
        code: "unsupported_target",
        details: {
          failure_kind: "truncated",
          format: "labview-rsrc",
          reason: `RSRC header needs 32 bytes; the container has ${String(availableBytes)}`,
          offset: 0,
          field: "header",
          available_bytes: availableBytes,
          required_bytes: 32,
        },
      });
    },
  );

  it("keeps a longer file that diverges inside the RSRC magic unrecognized", async () => {
    const refusal = await refusalMessage(
      "diverged.vi",
      Buffer.concat([Buffer.from("RSRC\r\r", "latin1"), Buffer.alloc(32)]),
    );
    expect(refusal).toMatchObject({
      details: { failure_kind: "unrecognized", format: "labview" },
    });
    expect(refusal.details).not.toHaveProperty("available_bytes");
  });

  it("reports a declared PE that cannot be admitted as unexamined", async () => {
    const refusal = await refusalMessage("broken.exe", mzWith("PE\0\0", 4));
    expect(refusal).toMatchObject({
      details: { failure_kind: "malformed", format: "pe" },
    });
  });

  it("reports an embedded container's parse failure in file coordinates", async () => {
    const container = labviewContainer();
    const info = container.readUInt32BE(16);
    const blockInfo = info + container.readUInt32BE(info + 44);
    const fieldAt = blockInfo + 4 + 8;
    container.writeUInt32BE(0, fieldAt);
    const direct = parseLabviewRsrc(container);
    expect(direct.ok).toBe(false);
    if (direct.ok) return;
    expect(direct.failure.failure.offset).toBe(fieldAt);

    const fixture = peResourceFixture(true, [
      { type: 10, name: 1, language: 1033, payload: container },
    ]);
    const origin = fixture.bytes.indexOf(container);
    expect(origin).toBeGreaterThan(0);
    const root = await createTestTempDirectory("rea-labview-embedded-fail-");
    const path = join(root, "fixture.exe");
    await writeFile(path, fixture.bytes);
    const provider = closedAfterTest(new LabviewArtifactProvider());
    const result = await provider.inspect({ path });
    if (result.ok) throw new Error("expected a parse refusal");
    expect(result.error).toBeInstanceOf(AnalysisTargetFailureError);
    if (!(result.error instanceof AnalysisTargetFailureError))
      throw result.error;
    expect(result.error.failure).toMatchObject({
      kind: "malformed",
      offset: origin + fieldAt,
    });
  });

  it("keeps the completed file identity on a later parse failure", async () => {
    const root = await createTestTempDirectory("rea-labview-identity-");
    const path = join(root, "fixture.vi");
    const bytes = Buffer.concat([Buffer.from("RSRC\r\n"), Buffer.alloc(10)]);
    await writeFile(path, bytes);
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatchObject({
        failure: {
          kind: "truncated",
          format: "labview-rsrc",
          offset: 0,
          field: "header",
          extent: { availableBytes: bytes.length, requiredBytes: 32 },
        },
      });
      expect(result.error.partialObservation).toMatchObject({
        kind: "file-snapshot-hash",
        path,
        bytes: bytes.length,
      });
    }
    await provider.close();
  });

  it("keeps failed cleanup with the input-size refusal", () => {
    const path = "/artifact/fixture.vi";
    const cause = new ArtifactReaderFailure(
      "limit",
      "Selected artifact exceeds the input allowance",
      {
        boundary: "file-size",
        cleanup: { reason: "descriptor close failed", resources: [path] },
      },
    );
    const projected = classifyProviderFailure(cause, labviewReadDialect(path));
    expect(projected.cleanupIncomplete).toBe(true);
    expect(projected.cleanupResources).toContain(path);
    const publicView = projectAnalysisError(projected);
    expect(publicView.details).toMatchObject({
      boundary: "file-size",
      truncated: true,
    });
  });

  it("states the input allowance when the size refusal has no pending cleanup", () => {
    const path = "/artifact/fixture.vi";
    const cause = new ArtifactReaderFailure(
      "limit",
      "Selected artifact exceeds the input allowance",
      {
        boundary: "file-size",
      },
    );
    const projected = classifyProviderFailure(cause, labviewReadDialect(path));
    const publicView = projectAnalysisError(projected);
    expect(publicView.details).toMatchObject({ boundary: "file-size" });
    expect(publicView.remediation.action).toContain(
      "256 MiB LabVIEW artifact input allowance",
    );
  });

  it("reports heap presence as unknown when content was not examined", async () => {
    const root = await createTestTempDirectory("rea-labview-unknown-");
    const path = join(root, "fixture.vi");
    await writeFile(
      path,
      buildLabviewRsrc([
        { ident: "vers", sections: [labviewVersionSection()] },
        { ident: "LVzp", sections: [Buffer.from("\x00\x00\x00\x01tree")] },
      ]),
    );
    const provider = new LabviewArtifactProvider();
    const result = await provider.inspect({ path });
    if (!result.ok) throw result.error;
    expect(result.value.block_diagram).toBe("unknown");
    expect(result.value.front_panel).toBe("unknown");
    expect(result.value.limitations.join(" ")).toContain(
      "unexamined content could still hold one",
    );
    await provider.close();
  });
});

describe("LabVIEW 8.2 block lists", () => {
  const undeclaredListSize = (source: Buffer): Buffer => {
    const container = Buffer.from(source);
    container.writeUInt32BE(0, container.readUInt32BE(16) + 48);
    return container;
  };

  it("reads a container that records no block-list size", () => {
    const container = buildLabviewRsrc(
      [{ ident: "vers", sections: [labviewVersionSection("8.2")] }],
      ["Compare.vi"],
    );
    const parsed = parseLabviewRsrc(undeclaredListSize(container));
    expect(parsed).toEqual(parseLabviewRsrc(container));
    expect(parsed).toMatchObject({
      ok: true,
      value: {
        labviewVersion: "8.2",
        blocks: [{ identifier: "vers", sections: [{ name: "Compare.vi" }] }],
      },
    });
  });

  it("keeps an unrecorded block list inside the info section", () => {
    const complete = undeclaredListSize(labviewContainer());
    const container = Buffer.concat([complete, Buffer.alloc(4096)]);
    const infoOffset = container.readUInt32BE(16);
    const blockInfo = infoOffset + container.readUInt32BE(infoOffset + 44);
    container.writeUInt32BE(200, blockInfo);
    expect(parseLabviewRsrc(container)).toMatchObject({
      ok: false,
      failure: {
        message: "truncated RSRC block headers",
        failure: {
          extent: { availableBytes: complete.length - (blockInfo + 4) },
        },
      },
    });
  });
});
