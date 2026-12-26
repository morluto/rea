import { expect, it } from "vitest";
import { EvmInterfaceService } from "./EvmInterfaceService.js";
import type { EvmInterfaceExecution } from "../../ports/evm/EvmInterfacePort.js";
import {
  evmInterfaceExecution,
  evmInterfaceFixture,
} from "../../../tests/fixtures/evm/interface.js";
import { err, ok } from "../../domain/result.js";
import {
  AnalysisCancelledError,
  AnalysisCapabilityUnavailableError,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { parseEvidence } from "../../domain/evidence.js";

const selection = {
  path: "/artifacts/source-owned.hex",
  encoding: "hex",
} as const;
const untouched = new EvmInterfaceService({
  inspect: () => {
    throw new Error("must not start");
  },
});

it.each([
  { path: "relative.hex", encoding: "hex" },
  { path: "/selected", encoding: "auto" },
  { path: "/selected" },
  { path: "/selected", encoding: "raw", approval: true },
  { path: "/selected", encoding: "hex", timeout_ms: 0 },
  { path: "/selected", encoding: "hex", timeout_ms: 2_147_483_648 },
])("rejects invalid selection before effects: %j", async (input) => {
  expect(await untouched.inspect(input)).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisInputError" },
  });
});
it.each(["carrier", "encoding", "subject-path", "digest", "no-subject"])(
  "rejects mismatched producer binding: %s",
  async (problem) => {
    const value = evmInterfaceFixture();
    if (problem === "carrier") value.artifact.path = "/other";
    if (problem === "encoding") value.artifact.encoding = "raw";
    const observed = evmInterfaceExecution(value);
    const execution = {
      ...observed,
      subject:
        problem === "no-subject"
          ? null
          : {
              path: problem === "subject-path" ? "/other" : selection.path,
              sha256:
                problem === "digest" ? "b".repeat(64) : value.artifact.sha256,
              format: "file" as const,
            },
    };
    const service = new EvmInterfaceService({
      inspect: () =>
        Promise.resolve(ok(execution as unknown as EvmInterfaceExecution)),
    });
    expect(await service.inspect(selection)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError", capturedOutput: value.diagnostics },
    });
  },
);
it("preserves provider failure and a completed observation on late cancellation", async () => {
  const failure = new AnalysisCapabilityUnavailableError(
    "evm",
    "inspect_evm_interface",
    "Selected limiter missing",
  );
  const service = new EvmInterfaceService({
    inspect: () => Promise.resolve(err(failure)),
  });
  expect(await service.inspect({ path: "/code", encoding: "raw" })).toEqual(
    err(failure),
  );
  const controller = new AbortController();
  const observed = evmInterfaceFixture();
  observed.diagnostics = {
    stdout: "selected\u0000",
    stderr: "warning",
    truncated: true,
  };
  const cancelled = new EvmInterfaceService({
    inspect: () => {
      controller.abort();
      return Promise.resolve(ok(evmInterfaceExecution(observed)));
    },
  });
  const late = await cancelled.inspect(selection, {
    signal: controller.signal,
  });
  if (late.ok) throw new Error("Expected late cancellation");
  expect(late.error).toBeInstanceOf(AnalysisCancelledError);
  expect(late.error.capturedOutput).toEqual(observed.diagnostics);
  expect(parseEvidence(late.error.partialObservation)).toMatchObject({
    operation: "inspect_evm_interface",
    normalized_result: observed,
  });
});

it("keeps malformed interface output ahead of a late cancellation", async () => {
  const controller = new AbortController();
  const malformed = evmInterfaceFixture();
  malformed.artifact.path = "/artifacts/other.hex";
  const result = await new EvmInterfaceService({
    inspect: () => {
      controller.abort();
      return Promise.resolve(ok(evmInterfaceExecution(malformed)));
    },
  }).inspect(selection, { signal: controller.signal });
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBeInstanceOf(AnalysisOutputError);
});

it("forwards and records only the selected timeout", async () => {
  const requests: unknown[] = [];
  const service = new EvmInterfaceService({
    inspect: (input) => {
      requests.push(input);
      return Promise.resolve(ok(evmInterfaceExecution()));
    },
  });
  const inputs = [selection, { ...selection, timeout_ms: 45_000 }];
  for (const input of inputs) {
    const result = await service.inspect({ ...input });
    if (!result.ok) throw result.error;
    expect(parseEvidence(result.value).parameters).toStrictEqual(input);
  }
  expect(requests).toStrictEqual(inputs);
});

it.each([undefined, null, "caller stopped", { requested: "stop" }])(
  "preserves the exact admission reason without invoking the provider: %j",
  async (reason) => {
    const controller = new AbortController();
    controller.abort(reason);
    const result = await untouched.inspect(selection, {
      signal: controller.signal,
    });
    if (result.ok) throw new Error("Expected cancellation");
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(controller.signal.reason);
  },
);
