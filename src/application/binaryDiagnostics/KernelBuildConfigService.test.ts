import { expect, it } from "vitest";
import { KernelBuildConfigService } from "./KernelBuildConfigService.js";
import { KERNEL_BUILD_CONFIG_PROVIDER } from "../../domain/investigationProviders.js";
import {
  inspectKernelBuildConfigInputSchema,
  type KernelBuildConfig,
} from "../../domain/native/kernelBuildConfig.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import {
  armZImageFixture,
  bzImageGzipFixture,
  bzImageXzFixture,
  kernelBuildConfigFixture,
  nonConfigGzipFixture,
  truncatedKernelConfigFixture,
} from "../../native/elf/KernelBuildConfig.fixture.js";
import { parseKernelBuildConfigFromHandle } from "../../native/elf/KernelBuildConfig.js";
import { bufferByteSource } from "../../domain/byteSource.js";

const identity = KERNEL_BUILD_CONFIG_PROVIDER;
const path = "/artifacts/vmlinux";

const reportOf = (bytes: Buffer): Promise<KernelBuildConfig> =>
  parseKernelBuildConfigFromHandle(
    bufferByteSource(bytes),
    { path, sha256: "a".repeat(64), bytes: bytes.length },
    inspectKernelBuildConfigInputSchema.parse({ path }),
  );

const serviceFor = (report: KernelBuildConfig) =>
  new KernelBuildConfigService({
    identity,
    inspect: () => Promise.resolve(ok(report)),
  });

const inflated = reportOf(bzImageGzipFixture());
const plain = reportOf(kernelBuildConfigFixture());

it("records file ranges only for file-space locations", async () => {
  const report = await inflated;
  const result = await serviceFor(report).inspect({ path });
  if (!result.ok) throw result.error;
  const ranges = result.value.locations?.filter(
    (location) => location.kind === "file-offset-range",
  );
  expect(ranges).toEqual([
    {
      kind: "file-offset-range",
      start: report.payload.offset,
      end: (report.payload.offset ?? 0) + (report.payload.bytes ?? 0),
    },
  ]);
});

it("refuses file coordinates for metadata read from an inflated payload", async () => {
  const report = await inflated;
  const { banner, config } = report;
  const { marker, gzip, end_marker } = config;
  if (
    banner.location === null ||
    marker === null ||
    gzip === null ||
    end_marker === null
  )
    throw new Error("Expected an inflated banner and framed config");
  for (const misplaced of [
    {
      ...report,
      banner: { ...banner, location: { ...banner.location, space: "file" } },
    },
    {
      ...report,
      config: {
        ...config,
        marker: { ...marker, space: "file" },
        gzip: { ...gzip, space: "file" },
        end_marker: { ...end_marker, space: "file" },
      },
    },
  ] satisfies KernelBuildConfig[]) {
    const result = await serviceFor(misplaced).inspect({ path });
    if (result.ok)
      throw new Error(
        "Evidence falsely attributed an inflated range to the file",
      );
    expect(result.error).toBeInstanceOf(AnalysisOutputError);
  }
});

it("rejects provider reports with inconsistent bounds, framing, or coverage", async () => {
  const [valid, unsupported, malformed, truncated] = await Promise.all([
    plain,
    reportOf(bzImageXzFixture()),
    reportOf(nonConfigGzipFixture()),
    reportOf(truncatedKernelConfigFixture()),
  ]);
  expect(await serviceFor(malformed).inspect({ path })).toMatchObject({
    ok: true,
    value: {
      normalized_result: {
        config: { status: "malformed", reason: "config_text_invalid" },
        coverage: { status: "unknown" },
      },
    },
  });
  const { gzip, end_marker } = valid.config;
  if (gzip === null || end_marker === null || unsupported.next_probe === null)
    throw new Error("Expected framed and unsupported fixture reports");
  const invalidReports = {
    "wrong examined count": {
      ...valid,
      coverage: { ...valid.coverage, examined_entries: 1 },
    },
    "gzip does not start after the opening marker": {
      ...valid,
      config: {
        ...valid.config,
        gzip: { ...gzip, offset: gzip.offset + 1, bytes: gzip.bytes - 1 },
      },
    },
    "closing marker overlaps the gzip trailer": {
      ...valid,
      config: {
        ...valid.config,
        end_marker: { ...end_marker, offset: end_marker.offset - 1 },
      },
    },
    "unsupported codec without recovery": { ...unsupported, next_probe: null },
    "empty option that carries a value": {
      ...valid,
      config: {
        ...valid.config,
        entries: valid.config.entries.map((entry, index) =>
          index === 0 ? { ...entry, kind: "empty" } : entry,
        ),
      },
    },
    "banner version differs from text": {
      ...valid,
      banner: { ...valid.banner, version: "9.9" },
    },
    "malformed text overclaimed as complete": {
      ...malformed,
      coverage: { ...malformed.coverage, status: "complete" },
    },
    "malformed text classified as a partial gap": {
      ...malformed,
      coverage: { ...malformed.coverage, status: "partial" },
    },
    "known truncation classified as unknown": {
      ...truncated,
      coverage: { ...truncated.coverage, status: "unknown" },
    },
    "known truncation classified as malformed": {
      ...truncated,
      config: { ...truncated.config, reason: "config_text_invalid" },
    },
    "empty limitations": {
      ...valid,
      limitations: [],
    },
    "non-untrusted banner trust": {
      ...valid,
      banner: {
        ...valid.banner,
        trust: "trusted" as KernelBuildConfig["banner"]["trust"],
      },
    },
  } satisfies Record<string, KernelBuildConfig>;
  for (const [defect, report] of Object.entries(invalidReports))
    expect(await serviceFor(report).inspect({ path }), defect).toMatchObject({
      ok: false,
      error: expect.any(AnalysisOutputError),
    });

  expect(
    await serviceFor({
      ...valid,
      limitations: ["This workflow does not execute the image."],
    }).inspect({ path }),
  ).toMatchObject({
    ok: true,
    value: {
      locations: expect.arrayContaining([
        { kind: "file-offset-range", start: gzip.offset - 8, end: gzip.offset },
        {
          kind: "file-offset-range",
          start: gzip.offset,
          end: end_marker.offset,
        },
        {
          kind: "file-offset-range",
          start: end_marker.offset,
          end: end_marker.offset + 8,
        },
      ]),
    },
  });
});

it("accepts a compressed ARM zImage report whose codec is unknown", async () => {
  const report = await reportOf(armZImageFixture());
  expect(await serviceFor(report).inspect({ path })).toMatchObject({
    ok: true,
    value: {
      normalized_result: {
        payload: { codec: null, status: "unsupported" },
        config: { status: "unsupported" },
      },
    },
  });
});

it("rejects a report whose page disagrees with the caller page", async () => {
  const result = await serviceFor(await plain).inspect({ path, limit: 1 });
  if (result.ok) throw new Error("Expected malformed provider output");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
});
