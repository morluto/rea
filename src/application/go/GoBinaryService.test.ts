import { opaqueAdmissionCancellationCases } from "../../../tests/fixtures/analysisAdmissionCancellation.js";
import { expect, it } from "vitest";
import { GoBinaryService } from "./GoBinaryService.js";
import type { GoBinaryPort } from "../../ports/go/GoBinaryPort.js";
import {
  AnalysisCapabilityUnavailableError,
  AnalysisInputError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import type { GoBinary } from "../../domain/go/goBinary.js";
import { ok } from "../../domain/result.js";

const identity = {
  id: "fixture-go",
  name: "Source-owned Go reader seam",
  version: "1",
};
const report: GoBinary = {
  artifact: { path: "/artifacts/program", sha256: "a".repeat(64), bytes: 1024 },
  format: "elf",
  architecture: "riscv64",
  bits: 64,
  byte_order: "little",
  build_info: null,
  limitations: ["Build information unavailable."],
};

const serviceFor = (inspect: GoBinaryPort["inspect"]) =>
  new GoBinaryService({ close: async () => {}, identity, inspect });

const path = report.artifact.path;
const inspect = (
  value: GoBinary,
  options: { include_string_literals?: boolean } = {},
) => serviceFor(async () => ok(value)).inspect({ path, ...options });

it("requires summary retention before reading, but preserves an unsupported architecture in complete evidence", async () => {
  let calls = 0;
  const service = serviceFor(async () => {
    calls++;
    return ok(report);
  });
  expect(await service.inspect({ path, detail: "summary" })).toMatchObject({
    ok: false,
    error: expect.any(AnalysisCapabilityUnavailableError),
  });
  expect(calls).toBe(0);
  const result = await service.inspect({ path });
  expect(calls).toBe(1);
  if (!result.ok) throw result.error;
  expect(result.value.subject).toMatchObject({
    local_path: path,
    identity: { architecture: null, sha256: report.artifact.sha256 },
  });
  expect(result.value.normalized_result).toEqual(report);
  expect(result.value.raw_result).toBeNull();
  expect(result.value.locations).toEqual([{ kind: "artifact-path", path }]);
});

it("preserves byte-valued build metadata and checks each source range", async () => {
  const moduleBytes = Buffer.concat([
    Buffer.from("3077af0c9274080241e1c107e6d618e6", "hex"),
    Buffer.from([0xff, 10]),
    Buffer.from("f932433186182072008242104116d8f2", "hex"),
  ]);
  const buildInfo: NonNullable<GoBinary["build_info"]> = {
    header_offset: 64,
    encoding: "inline",
    go_version: null,
    go_version_bytes_base64: "/w==",
    module_text: null,
    module_bytes_base64: moduleBytes.toString("base64"),
    version_location: { offset: 128, bytes: 1 },
    module_location: { offset: 256, bytes: moduleBytes.length },
    module: {
      path: null,
      main: null,
      dependencies: [],
      settings: [],
      unparsed_lines: [],
      unparsed_line_bytes_base64: ["/w=="],
      complete: false,
    },
  };
  const partial: GoBinary = {
    ...report,
    build_info: buildInfo,
    limitations: ["Some embedded strings contain non-UTF-8 bytes."],
  };
  const result = await inspect(partial);
  if (!result.ok) throw result.error;
  expect(result.value.normalized_result).toEqual(partial);
  expect(result.value.locations).toContainEqual({
    kind: "file-offset-range",
    start: 64,
    end: 96,
  });
  for (const invalid of [
    { version_location: { offset: 128, bytes: 2 } },
    { header_offset: 993 },
    { version_location: { offset: 1024, bytes: 1 } },
    { module_location: { offset: 1023, bytes: moduleBytes.length } },
  ]) {
    const rejected = await inspect({
      ...partial,
      build_info: { ...buildInfo, ...invalid },
    });
    expect(rejected, JSON.stringify(invalid)).toMatchObject({
      ok: false,
      error: expect.any(AnalysisOutputError),
    });
  }
});

it("requires function coverage only when explicitly requested", async () => {
  const withFunctions: GoBinary = {
    ...report,
    functions: {
      state: "unavailable",
      table: { offset: 256, bytes: 128 },
      reason: "malformed",
      limitation: "Example table is malformed.",
      entries: [],
    },
  };
  const variant = serviceFor(async () => ok(withFunctions));
  const admitted = await variant.inspect({ path, functions: true });
  if (!admitted.ok) throw admitted.error;
  expect(admitted.value.parameters).toEqual({ path, functions: true });
  expect(admitted.value.normalized_result).toEqual(withFunctions);
  expect(admitted.value.locations).toContainEqual({
    kind: "file-offset-range",
    start: 256,
    end: 384,
  });
  const noFunctions = serviceFor(async () => ok(report));
  expect(await noFunctions.inspect({ path, functions: true })).toMatchObject({
    ok: false,
    error: expect.any(AnalysisOutputError),
  });
  expect(await variant.inspect({ path, functions: false })).toMatchObject({
    ok: false,
    error: expect.any(AnalysisOutputError),
  });
  expect(await noFunctions.inspect({ path, functions: false })).toMatchObject({
    ok: true,
    value: { normalized_result: report },
  });
});

it.each([false, true])(
  "rejects changed reader identity (late cancellation=%s)",
  async (cancel) => {
    const controller = new AbortController();
    const result = await serviceFor(async () => {
      if (cancel) controller.abort();
      return ok({
        ...report,
        artifact: { ...report.artifact, path: "/other" },
      });
    }).inspect({ path }, { signal: controller.signal });
    expect(result).toMatchObject({
      ok: false,
      error: expect.any(AnalysisOutputError),
    });
  },
);

opaqueAdmissionCancellationCases(serviceFor);

it("validates string_literals input options and output invariants", async () => {
  let calls = 0;
  const service = serviceFor(() => {
    calls += 1;
    return Promise.resolve(ok(report));
  });
  for (const invalidInput of [
    { path, max_string_literals: 10 },
    {
      path,
      include_string_literals: false,
      max_string_literals: 10,
    },
    {
      path,
      include_string_literals: true,
      max_string_literals: 0,
    },
    {
      path,
      include_string_literals: true,
      max_string_literals: Number.MAX_SAFE_INTEGER + 1,
    },
  ]) {
    const refused = await service.inspect(invalidInput);
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.error).toBeInstanceOf(AnalysisInputError);
  }
  expect(calls).toBe(0);
  const input = {
    path,
    include_string_literals: true,
    max_string_literals: 10_001,
  };
  const admitted = await service.inspect({ ...input });
  if (!admitted.ok) throw admitted.error;
  expect(admitted.value.parameters).toEqual(input);
  expect(calls).toBe(1);

  const baseLiterals: NonNullable<GoBinary["string_literals"]> = {
    evidence_kind: "inferred",
    discovered_count: 2,
    aggregate_bytes: 10,
    max_items: 100,
    truncated: false,
    items: [
      {
        value: "alpha",
        location: { offset: 64, bytes: 5 },
        first_header_offset: 256,
        reference_count: 1,
      },
      {
        value: "bravo",
        location: { offset: 69, bytes: 5 },
        first_header_offset: 272,
        reference_count: 2,
      },
    ],
  };

  const literals = (string_literals: typeof baseLiterals) =>
    inspect({ ...report, string_literals }, { include_string_literals: true });
  const complete = await literals(baseLiterals);
  if (!complete.ok) throw complete.error;
  expect(complete.value.normalized_result).toMatchObject({
    string_literals: baseLiterals,
  });
  for (const malformedStrings of [
    { ...baseLiterals, aggregate_bytes: 9 },
    { ...baseLiterals, discovered_count: 3, truncated: false },
    {
      ...baseLiterals,
      items: [baseLiterals.items[1]!, baseLiterals.items[0]!],
    },
    {
      ...baseLiterals,
      items: [
        { ...baseLiterals.items[0]!, first_header_offset: 1020 },
        baseLiterals.items[1]!,
      ],
    },
  ]) {
    const out = await literals(malformedStrings);
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.error).toBeInstanceOf(AnalysisOutputError);
  }
});
