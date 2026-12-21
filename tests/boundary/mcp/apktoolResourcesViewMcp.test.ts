import { availableFixtureProvider } from "../../fixtures/analysisExecution.js";
import { expect, it } from "vitest";
import type { RequestAnalysisPort } from "../../../src/ports/AnalysisProvider.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import type { ApktoolRequest } from "../../../src/domain/apktool/apktoolResourceAnalysis.js";
import { ok } from "../../../src/domain/result.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { listedEvidenceCaller } from "../../support/mcp/listedEvidenceCaller.js";

const identity = { id: "apktool", name: "Apktool", version: "3.0.3" };
const client = {
  command: "/usr/bin/apktool",
  command_source: "path",
  apktool_version: "3.0.3",
};

const resourceIds = {
  source_path: "res/values/public.xml",
  status: "present",
  coverage: "complete",
  unparsed_count: 0,
  entries: [
    { type: "color", name: "accent", id: "0x7f010000" },
    { type: "string", name: "title", id: "0X7F0200aB" },
  ],
};

const decode = (
  count: number,
  locales: readonly string[] | undefined,
  valueBytes = 0,
  includeStrings = true,
  includeResourceIds = false,
) => {
  const table = (locale: string | null) => {
    const strings = Array.from({ length: count }, (_, index) => ({
      name:
        index % 10 === 0 ? `audio_${String(index)}` : `name_${String(index)}`,
      value: `${locale ?? "default"} value ${String(index)}${"v".repeat(valueBytes)}`,
    }));
    return {
      locale,
      status: "present",
      strings,
      total_count: count,
      unparsed_count: 0,
      coverage: "complete",
    };
  };
  const tables = [null, ...(locales ?? [])].map(table);
  return {
    client,
    target: { path: "/targets/probe.apk", bytes: 8524, sha256: "a".repeat(64) },
    metadata: {
      version_name: "1.2.3",
      version_code: "7",
      min_sdk_version: "24",
      target_sdk_version: "34",
      package_name: "com.rea.apktool.probe",
    },
    manifest: `<manifest package="com.rea.apktool.probe">${" ".repeat(count * 20)}</manifest>`,
    strings: locales === undefined && includeStrings ? tables[0]!.strings : [],
    locale: null,
    locales: ["de", "ja"],
    ...(locales === undefined ? {} : { string_tables: tables }),
    ...(includeResourceIds ? { resource_ids: resourceIds } : {}),
    decoded_file_count: 5,
    coverage: "complete",
  };
};

const connect = async (count: number, valueBytes = 0) => {
  const provider: RequestAnalysisPort<ApktoolRequest> = {
    inspectAvailability: async () => availableFixtureProvider(),
    async close() {},
    async execute(request) {
      const result =
        request.operation === "decode_android_resources"
          ? decode(
              count,
              request.input.locales,
              valueBytes,
              request.input.include_strings,
              request.input.include_resource_ids,
            )
          : { client };
      return ok(createAnalysisExecution(result, identity));
    },
  };
  const { client: mcp } = await createApplicationMcpHarness({
    serverOptions: { apktoolAnalysis: provider },
    testDelivery: "budgeted",
  });
  const { call, reply } = await listedEvidenceCaller(mcp);
  return { call, reply };
};

const path = "/targets/probe.apk";

it("summarizes a large decode and pages its strings and manifest", async () => {
  const { call } = await connect(2_000);
  const summary = await call("decode_android_resources", { path });
  expect(summary).toMatchObject({
    operation: "inspect_analysis_view",
    normalized_result: {
      kind: "summary",
      parent_operation: "decode_android_resources",
      summary: {
        primary_strings: { returned_count: 2_000 },
        manifest: { code_units: expect.any(Number) },
        locales: ["de", "ja"],
      },
    },
  });
  expect(summary.normalized_result).not.toHaveProperty("summary.strings");
  const source = {
    kind: "retained-evidence",
    evidence_id: summary.evidence_links[0],
  };

  const audio = await call("inspect_analysis_view", {
    source,
    view: {
      kind: "android-resources",
      facet: "strings",
      name_prefixes: ["audio_"],
      limit: 3,
    },
  });
  expect(audio.normalized_result).toMatchObject({
    items: [
      { locale: null, name: "audio_0" },
      { name: "audio_10" },
      { name: "audio_20" },
    ],
    coverage: { total: 200, next_offset: 3 },
    decode_coverage: "complete",
  });

  const manifest = await call("inspect_analysis_view", {
    source,
    view: { kind: "android-resources", facet: "manifest", limit: 20 },
  });
  expect(manifest.normalized_result).toMatchObject({
    item: { text: '<manifest package="c' },
    coverage: { next_offset: 20 },
  });
});

it("answers a strings view in the decode call across selected locales", async () => {
  const { call, reply } = await connect(2_000);
  const page = await call("decode_android_resources", {
    path,
    locales: ["de", "ja"],
    string_tables_only: true,
    detail: "summary",
    view: {
      kind: "android-resources",
      facet: "strings",
      locales: ["de", "ja"],
      names: ["name_7"],
    },
  });
  expect(page.normalized_result).toMatchObject({
    kind: "android-resources",
    facet: "strings",
    items: [
      { locale: "de", name: "name_7", value: "de value 7" },
      { locale: "ja", name: "name_7", value: "ja value 7" },
    ],
    tables: [
      { locale: "de", total_count: 2_000, returned_count: 2_000 },
      { locale: "ja", total_count: 2_000, returned_count: 2_000 },
    ],
    coverage: { total: 2 },
  });

  const undecoded = await reply("decode_android_resources", {
    path,
    locales: ["de"],
    detail: "summary",
    view: { kind: "android-resources", facet: "strings", locales: ["fr"] },
  });
  expect(undecoded.isError).toBe(true);
  expect(JSON.stringify(undecoded.content)).toContain("no string table for");
  expect(JSON.stringify(undecoded.content)).toContain("Decoded tables: null");

  const misplaced = await reply("decode_android_resources", {
    path,
    view: { kind: "android-resources", facet: "manifest" },
  });
  expect(misplaced.isError).toBe(true);
});

it("returns a small decode inline when detail is omitted", async () => {
  const { call } = await connect(3);
  expect(await call("decode_android_resources", { path })).toMatchObject({
    operation: "decode_android_resources",
    normalized_result: { strings: [{}, {}, {}] },
  });
});

it("ends a strings page at the view bytes and continues after it", async () => {
  const { call } = await connect(10, 400_000);
  const page = await call("decode_android_resources", {
    path,
    detail: "summary",
    view: { kind: "android-resources", facet: "strings" },
  });
  expect(page.normalized_result).toMatchObject({
    items: [{ name: "audio_0" }, { name: "name_1" }],
    byte_limited: true,
    coverage: { total: 10, next_offset: 2 },
  });
  const source = {
    kind: "retained-evidence",
    evidence_id: page.evidence_links[0],
  };
  for (const offset of [2, 4, 6, 8]) {
    const next = await call("inspect_analysis_view", {
      source,
      view: { kind: "android-resources", facet: "strings", offset },
    });
    expect(next.normalized_result).toMatchObject({
      items: [{ name: `name_${offset}` }, { name: `name_${offset + 1}` }],
      byte_limited: offset < 8,
      coverage: { total: 10, next_offset: offset < 8 ? offset + 2 : null },
    });
  }
});

it("refuses a strings view of a decode that read no strings", async () => {
  const { reply } = await connect(2_000);
  const refused = await reply("decode_android_resources", {
    path,
    include_strings: false,
    detail: "summary",
    view: { kind: "android-resources", facet: "strings" },
  });
  expect(refused.isError).toBe(true);
  expect(JSON.stringify(refused.content)).toContain("include_strings false");
});

it("serves requested APK resource IDs as complete Evidence and retained pages", async () => {
  const { call, reply } = await connect(3);
  const missing = await reply("decode_android_resources", {
    path,
    detail: "summary",
    view: { kind: "android-resources", facet: "resource_ids" },
  });
  expect(missing.isError).toBe(true);
  expect(JSON.stringify(missing.content)).toContain(
    "include_resource_ids true",
  );

  const full = await call("decode_android_resources", {
    path,
    include_resource_ids: true,
    detail: "complete",
  });
  expect(full.normalized_result).toMatchObject({ resource_ids: resourceIds });
  const summary = await call("decode_android_resources", {
    path,
    include_resource_ids: true,
    detail: "summary",
  });
  expect(summary.normalized_result).toMatchObject({
    summary: { resource_ids: { status: "present", returned_count: 2 } },
  });
  expect(summary.normalized_result).not.toHaveProperty(
    "summary.resource_ids.entries",
  );
  const source = {
    kind: "retained-evidence",
    evidence_id: summary.evidence_links[0],
  };
  const read = (offset: number) =>
    call("inspect_analysis_view", {
      source,
      view: {
        kind: "android-resources",
        facet: "resource_ids",
        offset,
        limit: 1,
      },
    });
  expect((await read(0)).normalized_result).toMatchObject({
    parent_evidence_id: source.evidence_id,
    artifact: { path, sha256: "a".repeat(64) },
    items: [resourceIds.entries[0]],
    coverage: { next_offset: 1 },
  });
  expect((await read(1)).normalized_result).toMatchObject({
    items: [resourceIds.entries[1]],
    coverage: { next_offset: null },
  });
});
