import { expect, it } from "vitest";

import {
  desktopFile,
  desktopFilesReport,
} from "../../../tests/fixtures/desktopFilesReport.js";
import { UNKNOWN_EVIDENCE_SUBJECT } from "../../../tests/fixtures/evidenceSubject.js";
import { evmInterfaceFixture } from "../../../tests/fixtures/evm/interface.js";
import { nativeRawLoadImageFixture } from "../../../tests/fixtures/nativeLoadImage.js";
import { projectView } from "../../../tests/fixtures/projectAnalysisView.js";
import {
  PAGED_TEXTS,
  readProjectedPages,
  viewPageRows,
} from "../../../tests/support/viewPages.js";
import {
  GRAPHQL_CONTRACT_PROFILE,
  type GraphqlContract,
} from "../apiContract/graphqlContract.js";
import { evidenceSubject } from "../evidence.js";
import { parseSvdInterruptMap } from "../firmware/firmwareSvdInterrupts.js";
import { parseFirmwareVectorTable } from "../firmware/firmwareVectorTableParser.js";
import { freezeOwnedJsonTreeSnapshot } from "../immutableJson.js";
import type { JsonValue } from "../jsonValue.js";
import { webTextFacts } from "../webContentArtifact.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";

interface PagedView {
  readonly name: string;
  readonly operation: string;
  readonly artifact?: { readonly path: string; readonly sha256: string };
  readonly subject?: ReturnType<typeof evidenceSubject>;
  readonly sealed?: boolean;
  readonly report: unknown;
  readonly view: Readonly<Record<string, unknown>> & {
    readonly kind: AnalysisViewRequest["kind"];
  };
  readonly rowsAt: string;
  readonly expected: readonly unknown[];
  readonly compact?: {
    readonly fields: readonly string[];
    readonly rows: readonly unknown[];
  };
}

const digest = "a".repeat(64);
const id = (prefix: string, index = 0) =>
  `${prefix}_${index.toString(16).padStart(64, "0")}`;
const guid = "00000000-0000-0000-0000-000000000000";
const withSkipped = ["skipped", ...PAGED_TEXTS];
const sourceRows = PAGED_TEXTS.map((_, index) => ({ source_index: index + 1 }));

const endpointComparison = (): PagedView => {
  const rows = withSkipped.map((text, index) => ({
    endpoint_id: id("static_endpoint", index),
    node_id: id("jag_node", index),
    observation_id: id("jag_observation", index),
    method: "GET",
    method_basis: "api-definition",
    origin: null,
    origin_basis: "unknown",
    path: `/${text}`,
    status: index === 0 ? "not-observed-in-capture" : "unknown",
    reason: index === 0 ? "no-observed-match" : "origin-required",
  }));
  return {
    name: "endpoint comparison",
    operation: "compare_static_and_observed_endpoints",
    report: {
      comparison_id: id("endpoint_comparison"),
      application: { evidence_id: id("ev"), graph_id: id("jag") },
      capture: {
        evidence_id: id("ev", 1),
        artifact: { path: "/fixture.har", sha256: null },
      },
      declared_origin: null,
      static_endpoints: rows,
      observed_groups: [],
      matches: [],
      summary: {
        static_network_endpoint_observations: rows.length,
        matched: 0,
        not_observed_in_capture: 1,
        unknown: rows.length - 1,
        observed_groups: 0,
        observed_without_static_match: 0,
        observed_unknown: 0,
        matches: 0,
      },
      source_coverage: {
        application: {
          status: "complete",
          truncated: false,
          omitted_count: null,
          limit_count: 0,
          limitation_count: 0,
        },
        capture_limitation_count: 0,
        observed_records_examined: 0,
        observed_records_total: 0,
        observed_records_excluded: 0,
      },
      evidence_links: [],
      limitations: [],
    },
    view: {
      kind: "endpoint-comparison",
      collection: "static-endpoints",
      fields: ["path"],
      statuses: ["unknown"],
    },
    rowsAt: "items",
    expected: rows
      .slice(1)
      .map(({ endpoint_id, path }) => ({ endpoint_id, path })),
  };
};

const uefiFirmware = (): PagedView => {
  const size = 4096 * (withSkipped.length + 1);
  return {
    name: "UEFI firmware file",
    operation: "inspect_uefi_firmware",
    artifact: { path: "/image.bin", sha256: digest },
    report: {
      parser: { name: "rea-uefi", version: "1" },
      input_size: size,
      flash_image: { sha256: digest, size, entry_basis: "fv-at-zero" },
      firmware_volumes: [
        {
          source_stream: null,
          parent_logical_path: null,
          logical_path: "fv",
          offset: 0,
          length: size,
          declared_length: size,
          depth: 0,
          parent_offset: null,
          sha256: digest,
          file_system_guid: guid,
          signature: "_FVH",
          header_length: 72,
          attributes: 0,
          revision: 2,
          ext_header_offset: null,
          block_map: [],
          ffs_files: withSkipped.map((ui_string, index) => ({
            source_stream: null,
            declared_length: 4096,
            offset: 4096 * (index + 1),
            header_length: 24,
            length: 4096,
            guid,
            type_code: index === 0 ? 1 : 7,
            type_name: index === 0 ? "raw" : "driver",
            attributes: 0,
            alignment: "1",
            state: 7,
            state_flags: ["data-valid"],
            checksum: "valid",
            ui_string,
            logical_path: `fv/file-${String(index)}`,
            volume_offset: 0,
            sha256: digest,
            sections: [],
          })),
        },
      ],
      psp_tables: [],
      psp_candidates: [],
      unknown_regions: [],
      integrity: [],
      coverage: "complete",
      limitations: [],
    },
    view: {
      kind: "uefi-firmware",
      collection: "files",
      type_names: ["driver"],
    },
    rowsAt: "items",
    expected: PAGED_TEXTS.map((ui_string, index) => ({
      source_index: index + 1,
      ui_string,
    })),
  };
};

const uefiExtraction = (): PagedView => {
  const files = withSkipped.map((ui_string, index) => ({
    relative_path: `payload-${String(index)}.bin`,
    path: `/output/payload-${String(index)}.bin`,
    size: index + 1,
    sha256: digest,
    original_file_range: null,
    source_stream: null,
    source_range: { offset: 0, length: index + 1 },
    runtime_address: null,
    media_type: index === 0 ? null : "application/octet-stream",
    source: "raw-section",
    parent_logical_path: null,
    ffs_file: {
      guid,
      ui_string,
      type_name: "driver",
      logical_path: "volume/file",
    },
  }));
  return {
    name: "size-ranked UEFI extraction",
    operation: "extract_uefi_firmware",
    artifact: { path: "/image.bin", sha256: digest },
    report: {
      parser: { name: "rea-uefi", version: "1" },
      selection: {
        offset: 0,
        length: 4096,
        source_stream: null,
        target_kind: "whole-image",
      },
      output_directory: "/output",
      coverage: "complete",
      files,
      derivations: [],
      extraction_gaps: [],
      diagnostics: "",
      published_bytes: files.reduce((total, { size }) => total + size, 0),
    },
    view: {
      kind: "uefi-extraction",
      collection: "files",
      order: "size-desc",
      media_types: ["application/octet-stream"],
    },
    rowsAt: "items",
    expected: sourceRows.toReversed(),
  };
};

const espNvs = (): PagedView => {
  const bytes = withSkipped.length * 4096;
  return {
    name: "ESP NVS entry",
    operation: "inspect_esp_nvs",
    report: {
      artifact: { path: "/fixture.bin", sha256: digest, bytes },
      partition_range: {
        start: 0,
        end: bytes,
        page_count: withSkipped.length,
        trailing_unaligned_bytes: 0,
      },
      coverage: {
        status: "complete",
        examined_pages: withSkipped.length,
        retained_entries: withSkipped.length,
        omitted_entries: 0,
      },
      pages: [],
      namespaces: [],
      entries: withSkipped.map((value_text, page_index) => ({
        page_index,
        entry_index: 0,
        file_offset: page_index * 4096 + 64,
        namespace_id: 1,
        namespace: page_index === 0 ? "skip" : "cfg",
        key: "entry",
        data_type: "sz",
        raw_type_code: 33,
        span: 126,
        value_text,
        value_integer: null,
        value_float: null,
        blob_size: null,
        blob_preview_hex: null,
        blob_sha256: null,
        crc_valid: true,
        completeness: "complete",
        superseded: false,
      })),
      corrupt_entry_count: 0,
      undecoded_page_count: 0,
      anomalies: [],
      limitations: [],
    },
    view: { kind: "esp-nvs", collection: "entries", namespace: "cfg" },
    rowsAt: "items",
    expected: PAGED_TEXTS.map((value_text, index) => ({
      source_index: index + 1,
      value_text,
    })),
  };
};

const nativeExports = (): PagedView => ({
  name: "native export",
  operation: "inspect_native_exports",
  report: {
    artifact: { path: "/fixture.dll", sha256: digest, bytes: 1_000_000 },
    format: "pe",
    architecture: "x86_64",
    bits: 64,
    image_base: "0x1000",
    export_directory: null,
    exports: withSkipped.map((text, ordinal) => ({
      name: ordinal === 0 ? text : `long${text}`,
      ordinal,
      address: "0x1000",
      forwarder: null,
    })),
    issues: [],
    limitations: [],
    coverage: {
      status: "complete",
      reason: null,
      examined_entries: withSkipped.length,
      exports: withSkipped.length,
    },
  },
  view: {
    kind: "native-exports",
    collection: "exports",
    fields: ["name"],
    name_prefixes: ["long"],
  },
  rowsAt: "items",
  expected: PAGED_TEXTS.map((text, index) => ({
    source_index: index + 1,
    name: `long${text}`,
  })),
});

const nativeRelocations = (): PagedView => {
  const report = nativeRawLoadImageFixture();
  report.observations.relocations = withSkipped.map((symbol, index) => ({
    address: `ram:0x${(0x400000 + 4 * index).toString(16)}`,
    segment: null,
    offset: null,
    status: "APPLIED",
    type: 1,
    symbol,
    values: [index],
    original_bytes_hex: null,
    memory_bytes_hex: null,
  }));
  const indices = sourceRows.map(({ source_index }) => source_index);
  return {
    name: "native relocation",
    operation: "inspect_native_load_image",
    artifact: {
      path: "/fixtures/relocations.bin",
      sha256: report.target_sha256,
    },
    report,
    view: {
      kind: "native-load-image",
      collection: "relocations",
      indices: [...indices.toReversed(), 1],
    },
    rowsAt: "items.rows",
    expected: PAGED_TEXTS.map((symbol, index) => ({
      source_index: index + 1,
      record: { symbol, values: [index + 1] },
    })),
    compact: {
      fields: [],
      rows: sourceRows.map((row) => ({ ...row, record: {} })),
    },
  };
};

const beamImports = (): PagedView => {
  const artifact = { path: "/fixtures/example.beam", sha256: digest };
  const imports = [...withSkipped, "unselected"].map((name, index) => ({
    module_index: index === 0 ? 1 : 2,
    module: index === 0 ? "excluded" : "𝒎",
    function_index: 3,
    function: name,
    arity: index,
  }));
  return {
    name: "BEAM import",
    operation: "inspect_erlang_beam",
    artifact,
    report: {
      artifact: { ...artifact, bytes: 14_400 },
      form: { location: { offset: 0, bytes: 14_400 }, size: 14_400 },
      chunks: [],
      atoms: null,
      atom_encoding: "utf8",
      exports: null,
      imports,
      lambdas: null,
      code: null,
      module: "example",
      coverage: { status: "complete", examined_chunks: 0, atoms: 0 },
      limitations: [],
    },
    view: {
      kind: "beam",
      collection: "imports",
      modules: ["𝒎"],
      indices: [...PAGED_TEXTS.keys(), PAGED_TEXTS.length].toReversed(),
    },
    rowsAt: "page.items",
    expected: imports
      .slice(1, -1)
      .map((row, index) => ({ ...row, source_index: index + 1 })),
    compact: {
      fields: ["module", "arity"],
      rows: imports.slice(1, -1).map(({ module, arity }, index) => ({
        module,
        arity,
        source_index: index + 1,
      })),
    },
  };
};

const vectorTable = (): PagedView => {
  const slots = 16 + PAGED_TEXTS.length;
  const tableBytes = Buffer.alloc(slots * 4);
  tableBytes.writeUInt32LE(0x20020000, 0);
  tableBytes.writeUInt32LE(0x08000081, 4);
  for (let slot = 16; slot < slots; slot += 1)
    tableBytes.writeUInt32LE(0x08000101, slot * 4);
  const interrupts = PAGED_TEXTS.map(
    (text, irq) =>
      `<interrupt><name>IRQ_${text}</name><value>${String(irq)}</value></interrupt>`,
  ).join("");
  const svd = parseSvdInterruptMap(
    `<device><peripherals><peripheral><name>IO</name>${interrupts}</peripheral></peripherals></device>`,
    { maxExpandedChars: 8 * ANALYSIS_VIEW_PAGE_BYTES },
  );
  if (!svd.ok) throw svd.error;
  const parsed = parseFirmwareVectorTable({
    artifact: {
      path: "/fixture.bin",
      sha256: digest,
      bytes: tableBytes.length,
    },
    architecture: "armv8-m.main",
    baseAddressHex: "0x08000000",
    vectorTableOffset: 0,
    maxEntries: slots,
    tableBytes,
    svdSupplied: true,
    svdMap: svd.value.byIrq,
    svdSkipped: svd.value.skipped,
  });
  if (!parsed.ok) throw parsed.error;
  return {
    name: "firmware vector",
    operation: "inspect_firmware_vector_table",
    report: parsed.value,
    view: { kind: "firmware-vector-table", collection: "arm_entries" },
    rowsAt: "items",
    expected: Array.from({ length: slots }, (_, source_index) =>
      source_index < 16
        ? { source_index }
        : {
            source_index,
            irq_number: source_index - 16,
            name: `IRQ_${PAGED_TEXTS[source_index - 16]!}`,
            name_basis: "explicit_profile",
            peripheral_name: "IO",
          },
    ),
  };
};

const webExecution = (): Pick<PagedView, "operation" | "report"> => {
  const url = "https://example.test/resource";
  const timestamp = "2026-01-01T00:00:00.000Z";
  const text = "/* retained source text */";
  const facts = webTextFacts(text);
  return {
    operation: "observe_web_execution",
    report: {
      browser: {
        product: "Chromium",
        protocol_version: "1",
        revision: "",
        user_agent: "",
        js_version: "",
      },
      target: {
        target_id: "1",
        origin: "https://example.test",
        initial_url: url,
        frame_id: "1",
        loader_id: null,
      },
      window: {
        armed_at: timestamp,
        ended_at: timestamp,
        requested_ms: 1,
        end_reason: "window_elapsed",
        producer_started_seconds: 0,
        producer_sampled_seconds: null,
      },
      coverage: {
        state: "unavailable",
        reason: null,
        offset_units: "utf16-code-units",
        end_offset: "exclusive",
        scripts: [],
        excluded_scripts: 0,
      },
      requests: withSkipped.map((detail, index) => ({
        request_id: `request-${String(index)}`,
        url,
        method: index === 0 ? "POST" : "GET",
        timestamp_seconds: 0,
        initiator_type: "script",
        reported_initiator: { detail },
        callsites: [],
        async_parent_ids: [],
        causal_attribution: "unknown",
      })),
      excluded_requests: 0,
      script_inventory: {
        main_document_scripts: 0,
        not_reported_script_ids: [],
        coverage_absence: "unknown",
      },
      sources: withSkipped.map((name, index) => ({
        script_id: `script-${String(index)}`,
        url,
        execution_context_id: 1,
        reported_execution_context: { name },
        reported_script_context_aux_data: null,
        frame_id: "1",
        producer_hash: null,
        source_map_url: null,
        has_source_url: false,
        language: "JavaScript",
        resource_start: null,
        source: {
          state: "captured",
          text,
          sha256: facts.sha256,
          utf8_bytes: facts.utf8Bytes,
          utf16_units: facts.utf16Units,
        },
      })),
      instrumentation: {
        resets_execution_counters: true,
        disables_optimized_execution: true,
        takes_one_resetting_sample: true,
        executes_selected_code: false,
        cleanup: "confirmed",
        page_ownership: "external",
      },
      limitations: [],
    },
  };
};

const sourceToBundle = (collection: "mappings" | "candidates"): PagedView => {
  const nodes = PAGED_TEXTS.map((_, index) => id("jag_node", index));
  const mapping = (
    index: number,
    current_node_ids: readonly string[],
    limitation: string,
  ) => ({
    mapping_id: id("stbc_item", index),
    source_path: `src/file-${String(index)}.js`,
    source_sha256: digest,
    source_language: "javascript",
    status: "modified",
    confidence: "high",
    current_node_ids,
    limitations: [limitation],
    candidates: current_node_ids.map((current_node_id) => ({
      current_node_id,
      current_node_kind: "javascript-module",
      score: 50,
      confidence: "high",
      signals: [
        {
          kind: "source-map-original-path",
          weight: 50,
          source_value: PAGED_TEXTS[nodes.indexOf(current_node_id)],
          current_values: ["index.js"],
        },
      ],
    })),
  });
  const items =
    collection === "candidates"
      ? [mapping(0, nodes, "shared")]
      : nodes.map((node, index) => mapping(index, [node], PAGED_TEXTS[index]!));
  return {
    name: `source-to-bundle ${collection}`,
    operation: "compare_source_to_bundle",
    report: {
      comparison_id: `stbc_${digest}`,
      reference: { root_sha256: digest, inventory_state: "complete" },
      application: {
        evidence_id: `ev_${digest}`,
        graph_id: `jag_${digest}`,
        root_artifact_sha256: digest,
      },
      scoring: {
        algorithm: "rea-source-to-bundle-signals",
        minimum_candidate_score: 20,
        weights: [],
      },
      summary: {
        unchanged: 0,
        modified: items.length,
        removed: 0,
        split: 0,
        merged: 0,
        duplicated: 0,
        unknown: 0,
      },
      items,
      unmapped_current_node_ids: [],
      coverage: {
        status: "complete-within-inputs",
        reference_inventory_state: "complete",
        application_graph_status: "complete",
        retained_source_files: items.length,
        retained_application_nodes: nodes.length,
        candidate_evaluations: nodes.length,
      },
      evidence_links: [`ev_${digest}`],
      limitations: [],
    },
    view: {
      kind: "source-to-bundle",
      collection,
      fields: [collection === "mappings" ? "limitations" : "signals"],
    },
    rowsAt: "items",
    expected: PAGED_TEXTS.map((text, index) =>
      collection === "mappings"
        ? {
            source_index: index,
            mapping_id: id("stbc_item", index),
            limitations: [text],
          }
        : {
            source_index: 0,
            candidate_index: index,
            mapping_id: id("stbc_item"),
            current_node_id: nodes[index],
            signals: [{ source_value: text }],
          },
    ),
  };
};

const graphqlFields = (): PagedView => {
  const fields = withSkipped.map((name, index) => {
    const owner_type_name = index === 0 ? "Other" : "Query";
    return {
      field_id: id("graphql_field", index),
      field_key: `${owner_type_name}.${name}`,
      owner_type_id: id("graphql_type"),
      owner_type_name,
      kind: "output" as const,
      name,
      type_ref: "String",
      named_type: "String",
      source: {
        role: "schema" as const,
        sha256: digest,
        start_utf16: 0,
        end_utf16: 1,
        line: 1,
        column: 1,
      },
    };
  });
  return {
    name: "GraphQL field",
    operation: "inspect_api_contract",
    report: {
      kind: "graphql-contract",
      format: "graphql-sdl",
      contract_id: `graphql_contract_${digest}`,
      decoder_profile: GRAPHQL_CONTRACT_PROFILE,
      interpreter: { id: "graphql-js", version: "16" },
      artifact: { path: "/schema.graphql", sha256: digest, bytes: 64 },
      operations_artifact: null,
      offset_units: "utf16-code-units",
      model_roots: { query: "Query", mutation: null, subscription: null },
      types: [],
      fields,
      definitions: [],
      references: [],
      fragment_spreads: [],
      diagnostics: [],
      summary: {
        types: 0,
        fields: fields.length,
        definitions: 0,
        references: 0,
        unknown_references: 0,
        model_only_references: 0,
        fragment_spreads: 0,
        unresolved_spreads: 0,
        diagnostics: 0,
      },
      source_coverage: {
        status: "complete-within-scope",
        schema_declarations: "complete",
        schema_model: "constructed",
        operations: "not-supplied",
        operation_validation: "field-resolution-only",
        endpoint_behavior: "unknown",
      },
      limitations: [],
    } satisfies GraphqlContract,
    view: {
      kind: "graphql-contract",
      collection: "fields",
      owner_type_names: ["Query"],
      fields: ["name", "field_key"],
    },
    rowsAt: "items",
    expected: fields
      .slice(1)
      .map(({ field_id, field_key, name }) => ({ field_id, field_key, name })),
  };
};

const playwrightEvents = (sealed: boolean): PagedView => {
  const events = withSkipped.map((text, ordinal) => ({
    event_id: id("trace_event", ordinal),
    stream_id: id("trace_stream"),
    ordinal,
    source: {
      member_id: id("trace_member"),
      line: ordinal + 1,
      record_pointer: "",
    },
    kind: ordinal === 0 ? "action-before" : "console",
    call_id: null,
    page_id: null,
    time: null,
    method: null,
    url: null,
    status: null,
    text,
    selector: null,
    resource_references: [],
    credential_redacted: false,
    reported: {},
    numeric_literals: [],
    redactions: [],
  }));
  const artifact = { path: "/trace.zip", sha256: digest };
  return {
    name: `Playwright event (sealed: ${String(sealed)})`,
    operation: "inspect_playwright_trace",
    artifact,
    sealed,
    report: {
      kind: "playwright-trace",
      trace_id: id("playwright_trace"),
      decoder_profile: "playwright-trace-v10",
      artifact: { ...artifact, bytes: 64 },
      ordering: "per-stream-source-order-only",
      streams: [],
      members: [],
      events,
      diagnostics: [],
      summary: {
        events: events.length,
        action_before: 1,
        action_after: 0,
        console: events.length - 1,
        network: 0,
        screenshots: 0,
        unavailable_references: 0,
      },
      source_coverage: {
        recording_completeness: "unknown",
        interpretation: "scoped",
        resource_contents: "not-decoded",
      },
      limitations: [],
    },
    view: {
      kind: "playwright-trace",
      collection: "events",
      kinds: ["console"],
      fields: ["text"],
    },
    rowsAt: "items",
    expected: events.slice(1).map(({ event_id, text }) => ({ event_id, text })),
  };
};

const desktopFiles = (): PagedView => {
  const files = withSkipped.map((text, index) =>
    desktopFile(index, index === 0 ? [] : [text]),
  );
  return {
    name: "desktop file",
    operation: "inspect_desktop_application",
    subject: UNKNOWN_EVIDENCE_SUBJECT,
    report: desktopFilesReport(files),
    view: {
      kind: "desktop-application",
      collection: "files",
      has_issues: true,
    },
    rowsAt: "items",
    expected: files.slice(1),
    compact: {
      fields: ["path"],
      rows: files.slice(1).map(({ file_id, path }) => ({ file_id, path })),
    },
  };
};

const dartPackages = (): PagedView => {
  const uris = PAGED_TEXTS.map((text) => `package:demo/界${text}`);
  return {
    name: "Dart package URI",
    operation: "inspect_dart_aot",
    report: {
      target: { path: "/source.apk", bytes: 10, sha256: digest },
      abi: "arm64-v8a",
      libapp: {
        coverage: "partial",
        bytes: 1,
        sha256: "b".repeat(64),
        snapshot_hash: null,
        snapshot_hash_candidates: [],
        snapshot_hash_sources: 0,
        sections: [],
      },
      string_pool: {
        policy: { run_bytes: 16_384 },
        coverage: "partial",
        package_uris: uris,
        package_uri_count_at_least: uris.length + 1,
        dart_uris: [],
        dart_uri_count_at_least: 0,
        class_like_tokens: [],
        class_like_token_count_at_least: 0,
        printable_run_count: uris.length,
      },
      coverage: "partial",
    },
    view: { kind: "dart-aot", collection: "package_uris" },
    rowsAt: "items",
    expected: uris,
  };
};

const evmFunctions = (): PagedView => {
  const fixture = evmInterfaceFixture();
  const { path, sha256 } = fixture.artifact;
  const artifact = { path, sha256 };
  const functions = PAGED_TEXTS.map((inferred_arguments, index) => ({
    selector: `0x${index.toString(16).padStart(8, "0")}`,
    bytecode_offset: 1,
    dispatch: "abi",
    inferred_arguments,
    inferred_state_mutability: null,
  }));
  return {
    name: "EVM function",
    operation: "inspect_evm_interface",
    artifact,
    subject: evidenceSubject({ ...artifact, format: "file" }),
    report: { ...fixture, functions },
    view: { kind: "evm", facet: "functions" },
    rowsAt: "item",
    expected: functions,
  };
};

const goLiterals = (): PagedView => {
  const items = withSkipped.map((text, index) => {
    const value = index === 0 ? text : `keep:é${text}`;
    return {
      value,
      location: { offset: 256 + index * 16, bytes: Buffer.byteLength(value) },
      first_header_offset: 64 + index * 16,
      reference_count: 1,
    };
  });
  const artifact = { path: "/artifacts/program", sha256: digest };
  return {
    name: "Go string literal",
    operation: "inspect_go_binary",
    artifact,
    subject: evidenceSubject({
      ...artifact,
      format: "elf",
      architecture: "x86_64",
    }),
    sealed: true,
    report: {
      artifact: { ...artifact, bytes: 10_000_000 },
      format: "elf",
      architecture: "amd64",
      bits: 64,
      byte_order: "little",
      build_info: null,
      string_literals: {
        evidence_kind: "inferred",
        items,
        discovered_count: items.length,
        aggregate_bytes: items.reduce(
          (total, { location }) => total + location.bytes,
          0,
        ),
        max_items: items.length,
        truncated: false,
      },
      limitations: [],
    },
    view: { kind: "go", collection: "string_literals", contains: "keep:" },
    rowsAt: "page.rows",
    expected: items
      .slice(1)
      .map(({ value }, index) => ({ index: index + 1, value })),
    compact: {
      fields: ["reference_count"],
      rows: sourceRows.map(({ source_index }) => ({
        index: source_index,
        reference_count: 1,
      })),
    },
  };
};

const rustPackages = (): PagedView => {
  const artifact = { path: "/artifacts/rust", sha256: digest };
  return {
    name: "Rust package",
    operation: "inspect_rust_binary",
    artifact,
    subject: evidenceSubject({
      ...artifact,
      format: "elf",
      architecture: "x86_64",
    }),
    sealed: true,
    report: {
      artifact: { ...artifact, bytes: 10_000_000 },
      format: "elf",
      architecture: "amd64",
      bits: 64,
      byte_order: "little",
      auditable_metadata: {
        section_name: ".dep-v0",
        file_offset: 32,
        section_bytes: 64,
        compressed_bytes: 64,
        uncompressed_bytes: 128,
        format_version: null,
        packages: withSkipped.map((name, index) => ({
          name,
          version: "1.0.0",
          source: "crates.io",
          kind: null,
          root: index === 0,
          dependencies: [],
          features: [`é${name}`],
        })),
        root_package_index: 0,
        dependency_edges: [],
        cyclic_dependency_indices: [],
      },
      rustc_commit: null,
      limitations: [],
    },
    view: {
      kind: "rust",
      collection: "packages",
      versions: ["1.0.0"],
      indices: sourceRows.map(({ source_index }) => source_index),
      fields: ["name", "version", "features"],
    },
    rowsAt: "page.rows",
    expected: PAGED_TEXTS.map((name, index) => ({
      index: index + 1,
      name,
      features: [`é${name}`],
    })),
    compact: {
      fields: ["version"],
      rows: sourceRows.map(({ source_index }) => ({
        index: source_index,
        version: "1.0.0",
      })),
    },
  };
};

it.each([
  endpointComparison(),
  uefiFirmware(),
  uefiExtraction(),
  espNvs(),
  nativeExports(),
  nativeRelocations(),
  beamImports(),
  vectorTable(),
  {
    ...webExecution(),
    name: "web execution request",
    view: { kind: "web-execution", collection: "requests", methods: ["GET"] },
    rowsAt: "items",
    expected: PAGED_TEXTS.map((_, index) => ({
      request_id: `request-${String(index + 1)}`,
    })),
  },
  {
    ...webExecution(),
    name: "web execution source",
    view: {
      kind: "web-execution",
      collection: "sources",
      script_ids: PAGED_TEXTS.map((_, index) => `script-${String(index + 1)}`),
    },
    rowsAt: "items",
    expected: PAGED_TEXTS.map((_, index) => ({
      script_id: `script-${String(index + 1)}`,
      source: expect.not.objectContaining({ text: expect.anything() }),
    })),
  },
  {
    name: "native feature trace unknown",
    operation: "trace_feature",
    report: {
      query: "goal",
      search_mode: "literal",
      matches: [],
      references: [],
      truncated: true,
      residual_unknowns: PAGED_TEXTS,
    },
    view: { kind: "native-feature-trace", collection: "unknowns" },
    rowsAt: "items.rows",
    expected: PAGED_TEXTS.map((_, source_index) => ({ source_index })),
  },
  sourceToBundle("mappings"),
  sourceToBundle("candidates"),
  graphqlFields(),
  playwrightEvents(false),
  playwrightEvents(true),
  desktopFiles(),
  dartPackages(),
  evmFunctions(),
  goLiterals(),
  rustPackages(),
] satisfies readonly PagedView[])(
  "keeps every selected $name row across byte-bounded pages",
  ({ operation, report, view, rowsAt, expected, ...options }: PagedView) => {
    const { artifact, subject, sealed = false, compact } = options;
    const parent = {
      evidenceId: `ev_${digest}`,
      operation,
      predicateType: "rea.analysis",
      normalizedResult: sealed
        ? freezeOwnedJsonTreeSnapshot(report as JsonValue)
        : report,
      sealedResult: sealed,
      ...(artifact === undefined ? {} : { artifact }),
      ...(subject === undefined ? {} : { subject }),
      limitations: [],
    };
    expect(readProjectedPages(parent, view, rowsAt)).toMatchObject(expected);

    if (compact === undefined) return;
    const page = projectView(parent, {
      ...view,
      fields: compact.fields,
      offset: 0,
      limit: 64,
    });
    expect(viewPageRows(page, rowsAt)).toEqual(compact.rows);
    expect(page).toMatchObject({
      coverage: { total: expected.length, next_offset: null },
    });
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      ANALYSIS_VIEW_PAGE_BYTES,
    );
  },
);
