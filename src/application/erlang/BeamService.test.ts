import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { expect, it } from "vitest";
import { BeamService } from "./BeamService.js";
import { ERLANG_BEAM_PROVIDER_IDENTITY } from "../../erlang/ErlangBeamProviderIdentity.js";
import type { ErlangBeam } from "../../domain/erlang/beam.js";
import { ok } from "../../domain/result.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";

const identity = ERLANG_BEAM_PROVIDER_IDENTITY;
const report: ErlangBeam = {
  artifact: {
    path: "/artifacts/app.beam",
    sha256: "a".repeat(64),
    bytes: 64,
  },
  form: { location: { offset: 0, bytes: 12 }, size: 4 },
  chunks: [],
  atoms: null,
  atom_encoding: null,
  exports: null,
  imports: null,
  lambdas: null,
  code: null,
  module: null,
  coverage: {
    status: "complete",
    examined_chunks: 0,
    atoms: 0,
    trailing_bytes: 0,
  },
  limitations: ["No atom table was present."],
};

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "app.beam",
    (inspect) => new BeamService({ close: async () => {}, identity, inspect }),
    "/artifacts/app\0.beam",
  );
});

it("discards an observation if the caller cancels while the provider completes", async () => {
  const controller = new AbortController();
  const reason = { source: "caller-request", operation: "cancel" };
  const service = new BeamService({
    close: async () => {},
    identity,
    inspect: () => {
      controller.abort(reason);
      return Promise.resolve(ok(report));
    },
  });
  const result = await service.inspect(
    { path: report.artifact.path },
    { signal: controller.signal },
  );
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBeInstanceOf(AnalysisCancelledError);
    expect(result.error.cause).toBe(reason);
  }
});
