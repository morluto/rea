import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";

import { artifactInventoryResultSchema } from "../artifactGraph.js";
import {
  constantsBlobWithHeader,
  moduleConstantsBlobBody,
} from "./NuitkaStream.fixture.js";
import {
  NUITKA_CONSTANT_VALUE_KINDS,
  nuitkaConstantValueSchema,
} from "./nuitkaFacts.js";
import { NUITKA_VERSION_BOUNDARIES } from "./NuitkaWireFormat.js";

const legacyInventory = {
  manifest: {
    manifest_id: `agm_${"b".repeat(64)}`,
    root_artifact_id: `art_${"a".repeat(64)}`,
    root_sha256: "c".repeat(64),
    root_format: "pyinstaller",
    graph_sha256: "d".repeat(64),
    node_count: 1,
    occurrence_count: 1,
    edge_count: 0,
  },
  nodes: [
    {
      artifact_id: `art_${"a".repeat(64)}`,
      format: "file",
      sha256: "c".repeat(64),
      size: 0,
      media_type: null,
      architecture: null,
      content_state: "materialized",
      limitations: [],
    },
  ],
  occurrences: [
    {
      occurrence_id: `occ_${"e".repeat(64)}`,
      artifact_id: `art_${"a".repeat(64)}`,
      parent_occurrence_id: null,
      logical_path: "app.py",
      entry_kind: "file",
      artifact_kind: "resource",
      artifact_format: "file",
      declared_size: 0,
      compressed_size: 0,
      executable: false,
      encrypted: false,
      hash_status: "verified",
      source_location: null,
      limitations: [],
    },
  ],
  edges: [],
  provenance: [],
  coverage: { scope: "root", status: "complete" },
  integrity_contradictions: [],
  limitations: [],
} as const;

describe("nuitka version boundary table", () => {
  it("records the kax-kay-stream range 1.9.7–4.3.5 without version-guessed field sets", () => {
    const boundary = NUITKA_VERSION_BOUNDARIES.find(
      (record) => record.feature === "kax-kay-stream",
    );
    expect(boundary?.support).toBe("supported");
    expect(boundary?.nuitkaVersions).toBe("1.9.7 – 4.3.5");
    expect(boundary?.notes).toMatch(/never the version number/i);
  });

  it("gates per-member CRC on the caching parameter, never the version", () => {
    const boundary = NUITKA_VERSION_BOUNDARIES.find(
      (record) => record.feature === "per-member-crc",
    );
    expect(boundary?.support).toBe("supported");
    expect(boundary?.nuitkaVersions).toMatch(/caching builds only/i);
    expect(boundary?.notes).toMatch(/never the version number/i);
  });

  it("scopes RT_RCDATA 27/3 and the constants CRC header to ≤4.0.8 Windows builds", () => {
    for (const feature of [
      "pe-rcdata-resources",
      "constants-blob-crc-header",
    ]) {
      const boundary = NUITKA_VERSION_BOUNDARIES.find(
        (record) => record.feature === feature,
      );
      expect(boundary?.support).toBe("supported");
      expect(boundary?.nuitkaVersions).toContain("4.0.8");
      expect(boundary?.notes).toMatch(/never the version number|absent/i);
    }
  });

  it("limits TOC support to develop 4.4rc12 commit e241721a", () => {
    const supported = NUITKA_VERSION_BOUNDARIES.find(
      (record) =>
        record.feature === "toc-layout" && record.support === "supported",
    );
    expect(supported?.nuitkaVersions).toContain("4.4rc12");
    expect(supported?.nuitkaVersions).toContain("e241721a");
  });

  it("marks release TOCs and unknown revisions explicitly unsupported", () => {
    const unsupported = NUITKA_VERSION_BOUNDARIES.filter(
      (record) => record.support === "unsupported",
    );
    expect(unsupported.map((record) => record.id)).toEqual([
      "toc-stable-release",
      "unknown-revision",
    ]);
    for (const record of unsupported)
      expect(record.nuitkaVersions.length).toBeGreaterThan(0);
  });
});

describe("legacy constants blob resource-3 header facts", () => {
  // A module product's resource 3: [u32 crc32][u32 size] header verified
  // against the body, size exactly matching the resource length.
  it("carries a CRC header whose fields match the body exactly", () => {
    const body = moduleConstantsBlobBody("hello_mod", [
      { kind: "text", value: "hello" },
    ]);
    const blob = constantsBlobWithHeader(body);

    expect(blob.readUInt32LE(4)).toBe(body.length);
    expect(blob.readUInt32LE(0)).toBe(crc32(body) >>> 0);
    expect(blob.length).toBe(8 + body.length);
  });
});

describe("nuitka container facts in persisted inventory", () => {
  it("parses legacy inventory evidence without any nuitka field", () => {
    const parsed = artifactInventoryResultSchema.parse(legacyInventory);

    expect("nuitka" in parsed).toBe(false);
    expect(parsed.manifest.root_format).toBe("pyinstaller");
    expect(parsed.occurrences[0]?.logical_path).toBe("app.py");
  });

  it("rejects unknown fields next to legacy inventory facts", () => {
    expect(
      artifactInventoryResultSchema.safeParse({
        ...legacyInventory,
        nuitka_unknown: {},
      }).success,
    ).toBe(false);
  });

  it("reserves the optional nuitka container facts field", () => {
    const parsed = artifactInventoryResultSchema.safeParse({
      ...legacyInventory,
      nuitka: {
        format_id: "nuitka",
        scope: "root",
        subject_occurrence_ids: [],
        layout_family: null,
        carrier: null,
        compile_mode: null,
        nuitka_version: null,
        python_version: null,
        entry_module: null,
        payload: null,
        constants_blob: null,
        standalone: null,
        modules: [],
        constants: [],
        unattributed_constant_blobs: [],
        module_listing: {
          status: "unknown",
          examined_count: 0,
          limitations: [],
        },
        constant_decoding: {
          status: "undecoded",
          decoded_count: 0,
          partial_count: 0,
          undecoded_count: 0,
          limitations: [],
        },
        limitations: [],
        unknowns: [],
      },
    });

    expect(
      parsed.success,
      "nuitka must be an accepted optional inventory field",
    ).toBe(true);
    expect(parsed.success && "nuitka" in parsed.data).toBe(true);
  });
});

describe("nuitka constant value schema", () => {
  /** One published value of every kind the 4.3.5 reader produces. */
  const EVERY_KIND = [
    { value_kind: "text", text: "hi", text_hex: "6869", text_byte_length: 2 },
    { value_kind: "text", text: null, text_hex: "eda080", text_byte_length: 3 },
    { value_kind: "bytes", bytes_hex: "0100ff", bytes_length: 3 },
    { value_kind: "bytearray", bytes_hex: "", bytes_length: 0 },
    { value_kind: "blob-data", data_hex: "5a", data_length: 1 },
    { value_kind: "bool", bool_value: false },
    {
      value_kind: "int",
      integer_decimal: "-340282366920938463463374607431768211456",
    },
    {
      value_kind: "float",
      float_value: null,
      float_bits_hex: "000000000000f0ff",
      float_special: "negative-infinity",
    },
    {
      value_kind: "complex",
      real: {
        float_value: 0,
        float_bits_hex: "0000000000000000",
        float_special: "positive-zero",
      },
      imag: {
        float_value: -2.25,
        float_bits_hex: "0000000000000940",
        float_special: null,
      },
    },
    { value_kind: "none" },
    { value_kind: "container", container_kind: "frozendict", element_count: 0 },
    { value_kind: "builtin", reference: "anonymous", index: 9, name: null },
    {
      value_kind: "code-object",
      code_kind: "generator-expression",
      name: "<genexpr>",
      line_number: 7,
      variable_count: 1,
      argument_count: 1,
      keyword_only_count: 0,
      positional_only_count: 0,
      qualname: null,
      free_variable_count: 1,
      flags: ["free-vars", "flag-0x80000000"],
    },
    { value_kind: "unknown", tag_hex: "3f" },
  ];

  it("names every value kind the schema publishes, and no other", () => {
    // The exported list feeds filters that select constants by kind; a
    // variant added to the schema without a place in the list fails here.
    const schemaKinds = nuitkaConstantValueSchema.options.map(
      (option) => option.shape.value_kind.value,
    );
    expect([...schemaKinds].sort()).toEqual(
      [...NUITKA_CONSTANT_VALUE_KINDS].sort(),
    );
  });

  it("accepts one published value of every kind", () => {
    for (const value of EVERY_KIND)
      expect(
        nuitkaConstantValueSchema.safeParse(value).success,
        value.value_kind,
      ).toBe(true);
    // The list above covers each kind once at least.
    expect(new Set(EVERY_KIND.map((value) => value.value_kind))).toEqual(
      new Set(NUITKA_CONSTANT_VALUE_KINDS),
    );
  });

  it("rejects shapes outside the 4.3.5 vocabulary", () => {
    for (const value of [
      // No representation is ever cut: a value too large stops its chunk.
      {
        value_kind: "text",
        text: "hi",
        text_hex: "6869",
        text_byte_length: 2,
        truncated: false,
      },
      { value_kind: "container", container_kind: "mapping", element_count: 1 },
      { value_kind: "builtin", reference: "module", index: null, name: "os" },
      {
        value_kind: "float",
        float_value: null,
        float_bits_hex: "0000000000000000",
      },
      { value_kind: "previous" },
    ])
      expect(nuitkaConstantValueSchema.safeParse(value).success).toBe(false);
  });
});
