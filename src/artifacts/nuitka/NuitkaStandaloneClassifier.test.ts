import { describe, expect, it } from "vitest";

import {
  nuitkaInventorySchema,
  nuitkaMetadataSchema,
  nuitkaStandaloneFactsSchema,
} from "../../domain/nuitka/nuitkaFacts.js";
import {
  classifyNuitkaStandaloneDirectory,
  type NuitkaStandaloneMemberEvidence,
} from "./NuitkaStandaloneClassifier.js";

const carrierMetadata = (): NuitkaStandaloneMemberEvidence["nuitka"] =>
  nuitkaMetadataSchema.parse({
    kind: "nuitka",
    layout_family: "kax-kay-stream",
    layout_revision: null,
    carrier: "elf-section",
    carrier_resource_type: null,
    carrier_resource_id: null,
    carrier_section: null,
    compile_mode: "unknown",
    nuitka_version: null,
    python_version: null,
    entry_module: null,
    payload_offset: 4096,
    payload_size: 128,
    payload_end: 4224,
    payload_compression: "none",
    payload_archive_mode: "none",
    payload_checksum_layout: "with-crc32",
    payload_encrypted: false,
    toc_offset: null,
    toc_size: null,
    body_offset: null,
    body_size: null,
    zero_padding_bytes: 0,
    trailing_carrier_bytes: 0,
    entry_layout: null,
    certificate_table_offset: null,
    machine: 183,
    evidence_source: "named-section",
  });

const member = (
  occurrence_id: string,
  overrides: Partial<NuitkaStandaloneMemberEvidence> = {},
): NuitkaStandaloneMemberEvidence => ({
  occurrence_id,
  nuitka: null,
  declared_entry_module: null,
  declared_module_name: null,
  imported_names: [],
  resolved_name: occurrence_id,
  declared_data_source: null,
  ...overrides,
});

describe("NuitkaStandaloneClassifier directory classification", () => {
  it("reports standalone when an entry and a resolvable runtime dependency are both confirmed", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-entry", {
        declared_entry_module: "hello",
        imported_names: ["libpython3.13.so.1.0"],
      }),
      member("occ-libpython", {
        nuitka: null,
        resolved_name: "libpython3.13.so.1.0",
      }),
      member("occ-data", { declared_data_source: "include-data-dir" }),
      member("occ-other", { nuitka: carrierMetadata() }),
    ]);
    expect(result.compile_mode).toBe("standalone");
    expect(result.facts.entry_occurrence_id).toBe("occ-entry");
    expect(result.facts.runtime_occurrence_ids).toEqual(["occ-libpython"]);
    expect(result.facts.data_occurrence_ids).toEqual(["occ-data"]);
    expect(result.facts.module_occurrence_ids).toEqual(["occ-other"]);
    expect(result.facts.evidence_source).toContain("module-metadata:entry");
    expect(result.facts.evidence_source).toContain("import-table");
    expect(result.facts.limitations).toEqual([]);
  });

  it("keeps compile_mode unknown when the entry exists but no runtime dependency resolves", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-entry", {
        declared_entry_module: "hello",
        imported_names: ["libpython3.13.so.1.0"],
      }),
      member("occ-other", { nuitka: carrierMetadata() }),
    ]);
    expect(result.compile_mode).toBe("unknown");
    expect(result.facts.entry_occurrence_id).toBe("occ-entry");
    expect(result.facts.runtime_occurrence_ids).toEqual([]);
    expect(result.facts.module_occurrence_ids).toEqual(["occ-other"]);
  });

  it("keeps compile_mode unknown when no member carries entry evidence", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-a", {
        nuitka: carrierMetadata(),
        imported_names: ["libpython3.13.so.1.0"],
      }),
      member("occ-b", { nuitka: null, resolved_name: "libpython3.13.so.1.0" }),
    ]);
    expect(result.compile_mode).toBe("unknown");
    expect(result.facts.entry_occurrence_id).toBeNull();
    // The carrier-confirmed importer still resolves its import; only
    // compile_mode stays unknown without a resolved entry.
    expect(result.facts.runtime_occurrence_ids).toEqual(["occ-b"]);
  });

  it("keeps the entry unresolved and compile_mode unknown when several members declare entry evidence", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-entry-1", { declared_entry_module: "hello" }),
      member("occ-entry-2", { declared_entry_module: "hello" }),
      member("occ-lib", {
        nuitka: null,
        resolved_name: "libpython3.13.so.1.0",
      }),
      member("occ-entry-1-import", {
        nuitka: carrierMetadata(),
        imported_names: ["libpython3.13.so.1.0"],
      }),
    ]);
    expect(result.compile_mode).toBe("unknown");
    expect(result.facts.entry_occurrence_id).toBeNull();
    // The carrier-confirmed importer still resolves its import; only
    // compile_mode stays unknown without a resolved entry.
    expect(result.facts.runtime_occurrence_ids).toEqual(["occ-lib"]);
    expect(
      result.facts.limitations.some((limitation) =>
        limitation.includes("entry-module evidence"),
      ),
    ).toBe(true);
  });

  it("never assigns roles without evidence, regardless of file names", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-runlike", { resolved_name: "libpython3.13.so.1.0" }),
      member("occ-datalike", { resolved_name: "data.txt" }),
    ]);
    expect(result.compile_mode).toBe("unknown");
    expect(result.facts.entry_occurrence_id).toBeNull();
    expect(result.facts.runtime_occurrence_ids).toEqual([]);
    expect(result.facts.data_occurrence_ids).toEqual([]);
    expect(result.facts.module_occurrence_ids).toEqual([]);
    expect(result.facts.limitations).toEqual([
      "2 directory members have no verifiable role evidence; their roles stay unknown.",
    ]);
  });

  it("reports confirmed carriers without entry evidence as compiled modules", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-mod-a", { nuitka: carrierMetadata() }),
      member("occ-mod-b", { nuitka: carrierMetadata() }),
    ]);
    expect(result.compile_mode).toBe("unknown");
    expect(result.facts.module_occurrence_ids).toEqual([
      "occ-mod-a",
      "occ-mod-b",
    ]);
    expect(result.facts.entry_occurrence_id).toBeNull();
  });

  it("emits facts without a compile_mode field and validates against the schema", () => {
    const result = classifyNuitkaStandaloneDirectory([
      member("occ-entry", {
        declared_entry_module: "hello",
        imported_names: ["libpython3.13.so.1.0"],
      }),
      member("occ-lib", { nuitka: null }),
    ]);
    expect("compile_mode" in result.facts).toBe(false);
    expect(nuitkaStandaloneFactsSchema.parse(result.facts)).toEqual(
      result.facts,
    );
  });
});

describe("nuitkaInventorySchema standalone backward compatibility", () => {
  const inventory = (): Record<string, unknown> => ({
    format_id: "nuitka",
    scope: "root",
    subject_occurrence_ids: ["occ-root"],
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
  });

  it("still parses legacy evidence whose standalone field is null", () => {
    const parsed = nuitkaInventorySchema.parse(inventory());
    expect(parsed.standalone).toBeNull();
  });

  it("accepts classified standalone facts in the inventory schema", () => {
    const facts = classifyNuitkaStandaloneDirectory([
      member("occ-entry", {
        declared_entry_module: "hello",
        imported_names: ["libpython3.13.so.1.0"],
      }),
      member("occ-lib", { nuitka: null }),
    ]).facts;
    const parsed = nuitkaInventorySchema.parse({
      ...inventory(),
      scope: "directory",
      standalone: facts,
    });
    expect(parsed.standalone).toEqual(facts);
  });
});
