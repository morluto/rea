import { AnalysisSettings } from "../AnalysisSettings.js";
import { runWithAnalysisOperationSnapshot } from "../../domain/analysisOperationSnapshot.js";
import type { ResolvedRokuPackageInput } from "../../domain/roku/rokuPackage.js";
import { rokuInspectionReport } from "../../../tests/fixtures/rokuInspectionReport.js";
import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { RokuPackageService } from "./RokuPackageService.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";

const identity = {
  id: "fixture-roku-package",
  name: "Source-owned Roku package reader seam",
  version: "1",
};

const report = rokuInspectionReport();

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "channel.zip",
    (inspect) =>
      new RokuPackageService({ close: async () => {}, identity, inspect }),
    "/artifacts/channel\0.zip",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new RokuPackageService({ close: async () => {}, identity, inspect }),
  );
  expect(evidence).toMatchObject({
    operation: "inspect_roku_package",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("rejects a report whose source file exceeds the selected budget", async () => {
  const service = new RokuPackageService({
    close: async () => {},
    identity,
    inspect: async () =>
      ok({
        ...report,
        source_files: [
          {
            path: "source/main.brs",
            bytes: 2048,
            functions: [],
            observe_field: [],
            network_uses: [],
          },
        ],
      }),
  });
  const rejected = await service.inspect({
    path: report.artifact.path,
    max_source_bytes: 1024,
  });
  expect(rejected.ok).toBe(false);
  if (!rejected.ok) expect(rejected.error).toBeInstanceOf(AnalysisOutputError);
  const allowed = await service.inspect({ path: report.artifact.path });
  if (!allowed.ok) throw allowed.error;
});

it("resolves inherited budgets once and keeps caller selections in Evidence", async () => {
  const received: ResolvedRokuPackageInput[] = [];
  const service = new RokuPackageService({
    close: async () => {},
    identity,
    inspect: async (input) => {
      received.push(input);
      return ok(report);
    },
  });
  const settings = new AnalysisSettings({});
  const call = async (input: Record<string, unknown> = {}) => {
    const result = await settings.run(() =>
      service.inspect({ path: report.artifact.path, ...input }),
    );
    if (!result.ok) throw result.error;
    return result.value;
  };
  await call();
  expect(received.at(-1)).toMatchObject({
    max_entries: 4096,
    max_report_bytes: 67108864,
  });
  const updated = settings.update({
    changes: [
      { setting: "artifact.member_count", action: "set", value: 10000 },
      { setting: "producer.output_bytes", action: "set", value: 1048576 },
    ],
  });
  if (!updated.ok) throw updated.error;
  for (let index = 0; index < 2; index++) {
    const result = await call();
    expect(received.at(-1)).toMatchObject({
      max_entries: 10000,
      max_report_bytes: 1048576,
    });
    expect(result.parameters).toEqual({ path: report.artifact.path });
  }
  await call({ max_entries: 4096, max_report_bytes: 67108864 });
  expect(received.at(-1)).toMatchObject({
    max_entries: 4096,
    max_report_bytes: 67108864,
  });
  const reset = settings.update({
    changes: [
      { setting: "artifact.member_count", action: "reset" },
      { setting: "producer.output_bytes", action: "reset" },
    ],
  });
  if (!reset.ok) throw reset.error;
  await call();
  expect(received.at(-1)).toMatchObject({
    max_entries: 4096,
    max_report_bytes: 67108864,
  });
});

it("uses launch seeds with Roku bounds and refuses invalid applicable seeds before reading", async () => {
  const received: ResolvedRokuPackageInput[] = [];
  const provider = {
    close: async () => {},
    identity,
    inspect: async (input: ResolvedRokuPackageInput) => {
      received.push(input);
      return ok(report);
    },
  };
  for (const [environment, entries, bytes] of [
    [
      { REA_ARTIFACT_MEMBER_COUNT: "200", REA_PRODUCER_OUTPUT_BYTES: "2048" },
      200,
      2048,
    ],
    [
      {
        REA_ARTIFACT_MEMBER_COUNT: "99999",
        REA_PRODUCER_OUTPUT_BYTES: "9999999999",
      },
      65536,
      536870912,
    ],
    [{ REA_PRODUCER_OUTPUT_BYTES: "1" }, 4096, 1024],
  ] as const) {
    const service = new RokuPackageService(provider, environment);
    const result = await service.inspect({ path: report.artifact.path });
    if (!result.ok) throw result.error;
    expect(received.at(-1)).toMatchObject({
      max_entries: entries,
      max_report_bytes: bytes,
    });
  }
  const service = new RokuPackageService(provider, {
    REA_ARTIFACT_MEMBER_COUNT: "bad",
    REA_PRODUCER_OUTPUT_BYTES: "bad",
  });
  const before = received.length;
  expect((await service.inspect({ path: report.artifact.path })).ok).toBe(
    false,
  );
  expect(received).toHaveLength(before);
  expect(
    (
      await service.inspect({
        path: report.artifact.path,
        max_entries: 2,
        max_report_bytes: 2048,
      })
    ).ok,
  ).toBe(true);
});

it("keeps the accepted budgets while another operation updates settings", async () => {
  const settings = new AnalysisSettings({});
  settings.update({
    changes: [
      { setting: "artifact.member_count", action: "set", value: 10000 },
    ],
  });
  const received: ResolvedRokuPackageInput[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const service = new RokuPackageService({
    close: async () => {},
    identity,
    inspect: async (input) => {
      received.push(input);
      await gate;
      return ok(report);
    },
  });
  const pending = settings.run(() =>
    service.inspect({ path: report.artifact.path }),
  );
  settings.update({
    changes: [
      { setting: "artifact.member_count", action: "set", value: 20000 },
    ],
  });
  release();
  expect((await pending).ok).toBe(true);
  expect(received[0]?.max_entries).toBe(10000);
  expect(
    (await settings.run(() => service.inspect({ path: report.artifact.path })))
      .ok,
  ).toBe(true);
  expect(received[1]?.max_entries).toBe(20000);
  expect(
    (
      await runWithAnalysisOperationSnapshot(
        { revision: 3, overrides: {} },
        () => service.inspect({ path: report.artifact.path }),
      )
    ).ok,
  ).toBe(true);
  expect(received[2]?.max_entries).toBe(4096);
});
