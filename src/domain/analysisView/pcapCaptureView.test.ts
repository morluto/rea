import { expect, it, vi } from "vitest";
import { createEvidence } from "../evidence.js";
import { freezeJsonSnapshot } from "../immutableJson.js";
import { pcapResultSchemas } from "../pcap/pcapAnalysis.js";
import { ANALYSIS_VIEW_PAGE_BYTES } from "./analysisViewErrors.js";
import { projectAnalysisView } from "./analysisView.js";
import type { AnalysisViewParent } from "./analysisViewParent.js";
import type { AnalysisViewRequest } from "./analysisViewRequest.js";

const capture = (
  tsharkStderr: string,
  dnsQueries: {
    query: string;
    query_labels_hex: string[] | null;
    response_addresses: string[];
    response_address_count: number;
  }[] = [],
  httpUris: string[] = [],
): AnalysisViewParent => {
  const target = {
    path: "/recordings/input.pcap",
    sha256: "c".repeat(64),
    bytes: 24,
  };
  const report = {
    client: {
      tshark_command: "/usr/bin/tshark",
      tshark_source: "path",
      tshark_version: "4.6.6",
      tshark_resolved_path: null,
      tshark_sha256: null,
      tshark_identity_status: "unresolved",
      capinfos_command: "/usr/bin/capinfos",
      capinfos_source: "path",
      capinfos_version: "4.6.6",
      capinfos_resolved_path: null,
      capinfos_sha256: null,
      capinfos_identity_status: "unresolved",
    },
    target,
    file_type: "pcap",
    encapsulation: "Ethernet",
    packet_count: 0,
    capture_start: null,
    capture_end: null,
    capture_duration_seconds: null,
    snapshot_length: null,
    endpoints: [],
    endpoint_count: 0,
    dns_queries: dnsQueries,
    dns_query_count: dnsQueries.length,
    tls_sni_values: [],
    tls_sni_count: 0,
    protocol_distribution: [],
    protocol_count: 0,
    http_request_uris: httpUris,
    http_request_uri_count: httpUris.length,
    http_uri_redaction_count: 0,
    unattributed_dns_addresses: [],
    unattributed_dns_address_count: 0,
    unattributed_dns_packet_count: 0,
    coverage: "complete",
    diagnostics: { capinfos_stderr: "", tshark_stderr: tsharkStderr },
  };
  const evidence = createEvidence(
    { ...target, format: "file" },
    { id: "fixture", name: "Fixture", version: "1" },
    {
      operation: "inspect_pcap_capture",
      parameters: { path: target.path },
      result: report,
      confidence: "derived",
      authority: "historical-reference",
    },
  );
  return {
    predicateType: evidence.predicate_type,
    evidenceId: evidence.evidence_id,
    operation: evidence.operation,
    normalizedResult: report,
    subject: evidence.subject,
    limitations: evidence.limitations,
  };
};

const diagnostics = (offset: number, limit: number) =>
  ({
    kind: "pcap",
    facet: "diagnostics",
    stream: "tshark",
    offset,
    limit,
  }) as const;

it("pages diagnostics without splitting a surrogate pair", () => {
  const parent = capture("ab😀cd");
  expect(projectAnalysisView(parent, diagnostics(3, 2))).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
  const first = projectAnalysisView(parent, diagnostics(0, 3));
  if (!first.ok) throw first.error;
  expect(first.value).toMatchObject({
    page: { facet: "diagnostics", text: "ab", status: "retained" },
    coverage: { examined: 2, total: 6, next_offset: 2 },
  });
  let text = "";
  for (let offset: number | null = 0; offset !== null;) {
    const page = projectAnalysisView(parent, diagnostics(offset, 3));
    if (!page.ok) throw page.error;
    if (page.value.kind !== "pcap" || page.value.page.facet !== "diagnostics")
      throw new Error("Expected a diagnostics page.");
    text += page.value.page.text;
    offset = page.value.coverage.next_offset;
  }
  expect(text).toBe("ab😀cd");
});

it("selects colliding DNS displays by label identity and retains unknown occurrences", () => {
  const parent = capture("", [
    {
      query: "a.b",
      query_labels_hex: ["612e62"],
      response_addresses: ["192.0.2.1"],
      response_address_count: 1,
    },
    {
      query: "a.b",
      query_labels_hex: ["61", "62"],
      response_addresses: ["192.0.2.2"],
      response_address_count: 1,
    },
    {
      query: "a.b",
      query_labels_hex: null,
      response_addresses: ["192.0.2.3"],
      response_address_count: 1,
    },
    {
      query: "a.b",
      query_labels_hex: null,
      response_addresses: ["192.0.2.4"],
      response_address_count: 1,
    },
  ]);
  const view = {
    kind: "pcap",
    facet: "dns-addresses",
    query: "a.b",
    offset: 0,
    limit: 64,
  } as const;
  expect(projectAnalysisView(parent, view)).toMatchObject({ ok: false });
  expect(
    projectAnalysisView(parent, { ...view, query_labels_hex: ["61", "62"] }),
  ).toMatchObject({ ok: true, value: { page: { items: ["192.0.2.2"] } } });
  expect(
    projectAnalysisView(parent, { ...view, query_index: 3 }),
  ).toMatchObject({ ok: true, value: { page: { items: ["192.0.2.4"] } } });
});

it.each([
  ["executable identity", ["client", "tshark_identity_status"]],
  ["DNS label identity", ["dns_queries", 0, "query_labels_hex"]],
] as const)(
  "refuses capture Evidence that omits %s instead of defaulting it",
  (_label, path) => {
    const parent = capture("", [
      {
        query: "a.example",
        query_labels_hex: ["61", "6578616d706c65"],
        response_addresses: ["192.0.2.9"],
        response_address_count: 1,
      },
    ]);
    const report = structuredClone(parent.normalizedResult) as Record<
      string,
      unknown
    >;
    let owner: unknown = report;
    for (const key of path.slice(0, -1))
      owner = (owner as Record<string | number, unknown>)[key];
    delete (owner as Record<string | number, unknown>)[path.at(-1)!];
    expect(
      projectAnalysisView(
        { ...parent, normalizedResult: report },
        { kind: "summary" },
      ),
    ).toMatchObject({
      ok: false,
      error: {
        _tag: "AnalysisInputError",
        issues: [{ path: ["source", "normalized_result", ...path] }],
      },
    });
  },
);

it("caches sealed pcap parents and matches query_index and query_labels_hex parity", () => {
  const queries = [
    {
      query: "a.b",
      query_labels_hex: ["612e62"],
      response_addresses: ["192.0.2.1"],
      response_address_count: 1,
    },
    {
      query: "a.b",
      query_labels_hex: ["61", "62"],
      response_addresses: ["192.0.2.2"],
      response_address_count: 1,
    },
    {
      query: "unique.example",
      query_labels_hex: null,
      response_addresses: ["192.0.2.3"],
      response_address_count: 1,
    },
  ];
  const unsealed = capture("", queries);
  const sealed: AnalysisViewParent = {
    ...unsealed,
    sealedResult: true,
    normalizedResult: freezeJsonSnapshot(
      structuredClone(unsealed.normalizedResult) as Record<string, never>,
    ),
  };
  const parseSpy = vi.spyOn(
    pcapResultSchemas.inspect_pcap_capture,
    "safeParse",
  );
  try {
    const views: AnalysisViewRequest[] = [
      { kind: "summary" },
      {
        kind: "pcap",
        facet: "dns-addresses",
        query: "a.b",
        query_index: 1,
        offset: 0,
        limit: 64,
      },
      {
        kind: "pcap",
        facet: "dns-addresses",
        query: "a.b",
        query_index: 1,
        query_labels_hex: ["61", "62"],
        offset: 0,
        limit: 64,
      },
      {
        kind: "pcap",
        facet: "dns-addresses",
        query: "a.b",
        query_index: 0,
        query_labels_hex: ["61", "62"],
        offset: 0,
        limit: 64,
      },
      {
        kind: "pcap",
        facet: "dns-addresses",
        query: "a.b",
        query_index: 99,
        offset: 0,
        limit: 64,
      },
      {
        kind: "pcap",
        facet: "dns-addresses",
        query: "unique.example",
        query_labels_hex: null,
        offset: 0,
        limit: 64,
      },
    ];

    const sealedResults = views.map((view) =>
      projectAnalysisView(sealed, view),
    );
    expect(parseSpy).toHaveBeenCalledTimes(1);
    for (const [index, view] of views.entries()) {
      const sealedResult = sealedResults[index]!;
      const unsealedResult = projectAnalysisView(unsealed, view);
      expect(sealedResult.ok).toBe(unsealedResult.ok);
      if (sealedResult.ok && unsealedResult.ok)
        expect(sealedResult.value).toEqual(unsealedResult.value);
    }
    expect(parseSpy).toHaveBeenCalledTimes(1 + views.length);
  } finally {
    parseSpy.mockRestore();
  }
});

it("continues byte-limited URI pages without dropping or truncating rows", () => {
  const uris = Array.from(
    { length: 48 },
    (_, index) => `/item/${String(index)}?${"x".repeat(30_000)}`,
  );
  const parent = capture("", [], uris);
  const request = (offset: number) =>
    projectAnalysisView(parent, {
      kind: "pcap",
      facet: "http-uris",
      limit: uris.length,
      offset,
    });
  const first = request(0);
  if (!first.ok) throw first.error;
  if (first.value.kind !== "pcap" || first.value.page.facet !== "http-uris")
    throw new Error("Expected a PCAP HTTP URI page");
  const next = first.value.coverage.next_offset;
  expect(next).toBe(first.value.page.items.length);
  expect(next).toBeGreaterThan(0);
  expect(next).toBeLessThan(uris.length);
  expect(first.value.coverage.total).toBe(uris.length);
  expect(Buffer.byteLength(JSON.stringify(first.value))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
  if (next === null) throw new Error("Expected continuation");
  const second = request(next);
  if (!second.ok) throw second.error;
  if (second.value.kind !== "pcap" || second.value.page.facet !== "http-uris")
    throw new Error("Expected a PCAP HTTP URI page");
  expect([...first.value.page.items, ...second.value.page.items]).toEqual(uris);
  expect(second.value.coverage.next_offset).toBeNull();
  expect(Buffer.byteLength(JSON.stringify(second.value))).toBeLessThanOrEqual(
    ANALYSIS_VIEW_PAGE_BYTES,
  );
});
