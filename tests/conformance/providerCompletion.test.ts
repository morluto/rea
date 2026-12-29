import { expect, it } from "vitest";
import { ok } from "../../src/domain/result.js";
import { WebNetworkCaptureService } from "../../src/application/WebNetworkCaptureService.js";
import { WebSourceLocationService } from "../../src/application/WebSourceLocationService.js";
import {
  webSourceLocationArgs,
  webSourceLocationFixture,
  webSourceMapDecoderFixture,
} from "../fixtures/webSourceLocation.js";
import { historicalHar } from "../fixtures/historicalHar.js";
import { BinaryLayoutService } from "../../src/application/binaryDiagnostics/BinaryLayoutService.js";
import {
  binaryLayoutFixture,
  BINARY_LAYOUT_TEST_PROVIDER,
} from "../fixtures/binaryDiagnostics/layout.js";
import { inspectionTestProvider } from "../fixtures/binaryDiagnostics/inspectionProvider.js";
import { PeResourcesService } from "../../src/application/binaryDiagnostics/PeResourcesService.js";
import { PE_RESOURCES_PROVIDER } from "../../src/domain/investigationProviders.js";
import { peResourceReportFixture } from "../fixtures/binaryDiagnostics/peResources.js";
import { RecordedCrashService } from "../../src/application/binaryDiagnostics/RecordedCrashService.js";
import {
  recordedCrashFixture,
  RECORDED_CRASH_TEST_PROVIDER,
} from "../fixtures/binaryDiagnostics/recordedCrash.js";
import { EvmInterfaceService } from "../../src/application/evm/EvmInterfaceService.js";
import {
  evmInterfaceExecution,
  evmInterfaceFixture,
} from "../fixtures/evm/interface.js";
import type { EvmInterfaceExecution } from "../../src/ports/evm/EvmInterfacePort.js";

const harReport = {
  decoder: { id: "fixture", name: "fixture", version: "1" },
  container: {
    reported: null,
    numeric_literals: [],
    redactions: [],
    records_pointer: "/log/entries",
  },
  total_records: 1,
  records: [
    {
      ordinal: 0,
      location: { kind: "json-pointer" as const, pointer: "/log/entries/0" },
      reported: historicalHar().log.entries[0] ?? null,
      numeric_literals: [],
      binary_fields: [],
      redactions: [],
      limitations: [],
    },
  ],
  artifact: { path: "/capture.har", sha256: "a".repeat(64), bytes: 10 },
  format: "har" as const,
  runtime_attribution: "unknown" as const,
  limitations: ["fixture"],
};

const elsewhere = <T extends { artifact: { path: string } }>(
  report: T,
  malformed: boolean,
): T =>
  malformed
    ? { ...report, artifact: { ...report.artifact, path: "/other" } }
    : report;

interface Completion {
  readonly malformed: boolean;
  readonly signal: AbortSignal;
  readonly cancel: () => void;
}

it.each<{
  operation: string;
  run: (completion: Completion) => Promise<unknown>;
  observed: object;
}>([
  {
    operation: "inspect_web_network_capture",
    run: ({ malformed, signal, cancel }) =>
      new WebNetworkCaptureService({
        inspect: async () => {
          cancel();
          return ok(elsewhere(harReport, malformed));
        },
      }).inspect(
        { capture_path: harReport.artifact.path, format: "har" },
        { signal },
      ),
    observed: {
      normalized_result: expect.objectContaining({
        artifact: harReport.artifact,
      }),
    },
  },
  {
    operation: "trace_web_source_location",
    run: ({ malformed, signal, cancel }) =>
      new WebSourceLocationService(
        { load: async () => ok(webSourceLocationFixture()) },
        {
          trace: async (input) => {
            const result = await webSourceMapDecoderFixture.trace(input);
            if (malformed && result.ok)
              result.value.url_context = "https://wrong.test/";
            cancel();
            return result;
          },
        },
      ).trace(webSourceLocationArgs, { signal }),
    observed: { operation: "trace_web_source_location" },
  },
  {
    operation: "inspect_binary_layout",
    run: ({ malformed, signal, cancel }) =>
      new BinaryLayoutService(
        inspectionTestProvider(BINARY_LAYOUT_TEST_PROVIDER, async () => {
          cancel();
          return ok(elsewhere(binaryLayoutFixture(), malformed));
        }),
      ).inspect({ path: "/artifacts/source-owned.elf" }, { signal }),
    observed: { operation: "inspect_binary_layout" },
  },
  {
    operation: "inspect_pe_resources",
    run: ({ malformed, signal, cancel }) =>
      new PeResourcesService({
        identity: PE_RESOURCES_PROVIDER,
        inspect: async () => {
          cancel();
          return ok(elsewhere(await peResourceReportFixture(), malformed));
        },
      }).inspect({ path: "/fixtures/example.exe" }, { signal }),
    observed: { operation: "inspect_pe_resources" },
  },
  {
    operation: "inspect_recorded_crash",
    run: ({ malformed, signal, cancel }) =>
      new RecordedCrashService(
        inspectionTestProvider(RECORDED_CRASH_TEST_PROVIDER, async () => {
          cancel();
          return ok(elsewhere(recordedCrashFixture(), malformed));
        }),
      ).inspect(
        {
          path: "/artifacts/source-owned.core",
          include_debugger_context: false,
        },
        { signal },
      ),
    observed: { operation: "inspect_recorded_crash" },
  },
  {
    operation: "inspect_evm_interface",
    run: ({ malformed, signal, cancel }) =>
      new EvmInterfaceService({
        inspect: async () => {
          cancel();
          return ok(
            evmInterfaceExecution(
              elsewhere(evmInterfaceFixture(), malformed),
            ) as EvmInterfaceExecution,
          );
        },
      }).inspect(
        { path: "/artifacts/source-owned.hex", encoding: "hex" },
        { signal },
      ),
    observed: { operation: "inspect_evm_interface" },
  },
])(
  "keeps valid $operation output on late cancellation, and refuses malformed output first",
  async ({ run, observed }) => {
    const complete = (malformed: boolean) => {
      const controller = new AbortController();
      return run({
        malformed,
        signal: controller.signal,
        cancel: () => controller.abort(),
      });
    };
    expect(await complete(false)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisCancelledError", partialObservation: observed },
    });
    expect(await complete(true)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  },
);
