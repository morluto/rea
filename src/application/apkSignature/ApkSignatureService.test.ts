import { apkSignatureResultSchema } from "../../domain/apkSignature/apkSignatureReport.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TextReader, Uint8ArrayWriter, ZipWriter } from "@zip.js/zip.js";
import { expect, it } from "vitest";
import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createTestTempFile } from "../../../tests/fixtures/temporaryDirectory.js";

import { ApkSignatureProvider } from "../../apkSignature/ApkSignatureProvider.js";
import { AnalysisCancelledError } from "../../domain/analysisErrorCore.js";
import { ok } from "../../domain/result.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { createEvidence } from "../../domain/evidence.js";
import { ApkSignatureService } from "./ApkSignatureService.js";

const unopened = new ApkSignatureService({
  async close() {},
  async inspect() {
    throw new Error("provider must not start");
  },
});

it("preserves pre-aborted cancellation reasons without starting the provider", async () => {
  const reason = new Error("cancelled before inspection");
  const result = await unopened.inspect(
    { path: join(tmpdir(), "unopened.apk") },
    { signal: AbortSignal.abort(reason) },
  );
  if (result.ok) throw new Error("expected cancellation");
  expect(result.error).toBeInstanceOf(AnalysisCancelledError);
  expect(result.error.cause).toBe(reason);
});

it("refuses summary acquisition before reading when complete Evidence cannot be retained", async () => {
  const result = await unopened.inspect({
    path: join(tmpdir(), "not-opened.apk"),
  });
  expect(result).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisCapabilityUnavailableError" },
  });
});

const unsignedApk = async () => {
  const writer = new ZipWriter(new Uint8ArrayWriter());
  await writer.add("classes.dex", new TextReader("x"));
  const path = await createTestTempFile(
    "rea-apk-service-",
    "unsigned.apk",
    await writer.close(),
  );
  const provider = closedAfterTest(new ApkSignatureProvider());

  const completed = await provider.inspect({ path });
  if (!completed.ok) throw completed.error;
  return { path, observed: completed.value };
};

it("retains completed APK provenance on success and late cancellation", async () => {
  const { path, observed } = await unsignedApk();
  const identity = { ...observed.provider, version: "fixture-1" };
  const profile = createAnalysisProfile(identity, { mode: "static" });
  const relationshipCoverage = {
    status: "unknown",
    reason: "Relationships were not inspected",
    limited_directions: ["callers", "callees"] as ["callers", "callees"],
  } as const;
  const source = createEvidence(observed.subject, identity, {
    operation: "read_apk_signing_block",
    parameters: { path },
    result: { observed: true },
  });
  const execution = {
    ...observed,
    provider: identity,
    analysisProfile: profile,
    relationshipCoverage,
    sourceEvidence: [source],
  };

  for (const cancelled of [false, true]) {
    const controller = new AbortController();
    const reason = new Error("late abort reason");
    const result = await new ApkSignatureService({
      close: () => Promise.resolve(),
      inspect: () => {
        if (cancelled) controller.abort(reason);
        return Promise.resolve(ok(execution));
      },
    }).inspect({ path, detail: "complete" }, { signal: controller.signal });

    expect(result.ok).toBe(!cancelled);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(AnalysisCancelledError);
      expect(result.error.cause).toBe(reason);
    }
    const evidence = result.ok ? result.value : result.error.partialObservation;
    expect(evidence).toMatchObject({
      operation: "inspect_apk_signature",
      normalized_result: observed.result,
      analysis_profile: profile,
      relationship_coverage: relationshipCoverage,
      evidence_links: [source.evidence_id],
    });
  }
});

it("rejects either provider path when it differs from the selected APK", async () => {
  const { path, observed } = await unsignedApk();
  const report = apkSignatureResultSchema.parse(observed.result);
  const other = path + ".other";
  for (const execution of [
    { ...observed, subject: { ...observed.subject, path: other } },
    {
      ...observed,
      result: { ...report, artifact: { ...report.artifact, path: other } },
    },
  ]) {
    const service = new ApkSignatureService({
      async close() {},
      async inspect() {
        return ok(execution);
      },
    });
    expect(await service.inspect({ path, detail: "complete" })).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  }
});
