import { expect, it } from "vitest";

import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";
import { inspectDebPackageInputSchema } from "../../domain/deb/debPackage.js";
import { ok } from "../../domain/result.js";
import type { DebPackagePort } from "../../ports/deb/DebPackagePort.js";
import { DebPackageService } from "./DebPackageService.js";
import { debPackageFixture } from "../../deb/DebPackage.fixture.js";
import { parseDebPackage } from "../../deb/DebPackageParser.js";
import { DEB_PACKAGE_PROVIDER_IDENTITY as identity } from "../../deb/DebPackageProviderIdentity.js";

const path = "/artifacts/hello.deb";
const bytes = debPackageFixture();
const report = await parseDebPackage(
  bytes,
  { path, sha256: "a".repeat(64), bytes: bytes.length },
  inspectDebPackageInputSchema.parse({ path }),
);

const serviceFor = (
  inspect: DebPackagePort["inspect"] = () => Promise.resolve(ok(report)),
) => new DebPackageService({ close: async () => {}, identity, inspect });

it("records the selected artifact as observed Evidence", async () => {
  const result = await serviceFor().inspect({ path });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    confidence: "observed",
    subject: { identity: { format: "file" } },
    normalized_result: report,
  });
  expect(result.value.locations).toEqual([
    { kind: "artifact-path", path },
    { kind: "file-offset-range", start: 0, end: report.artifact.bytes },
  ]);
  expect(result.value.parameters).toEqual({ path });
});

it.each(
  Object.entries({
    max_file_bytes: bytes.length,
    max_ar_members: report.coverage.ar_members,
    max_control_entries: report.coverage.control_entries,
    max_data_entries: report.coverage.data_entries,
  }),
)(
  "records only the caller's %s and rejects excess usage",
  async (name, limit) => {
    const service = serviceFor();
    const selected = { path, [name]: limit };
    const result = await service.inspect({ ...selected });
    if (!result.ok) throw result.error;
    expect(result.value.parameters).toEqual(selected);
    expect(await service.inspect({ path, [name]: limit - 1 })).toMatchObject({
      ok: false,
      error: expect.any(AnalysisOutputError),
    });
  },
);

it("preserves malformed provider output instead of relabeling it as a late abort", async () => {
  const controller = new AbortController();
  const service = serviceFor(async () => {
    controller.abort(new Error("later caller stop"));
    return ok({
      ...report,
      artifact: { ...report.artifact, path: "/different.deb" },
    });
  });
  const result = await service.inspect({ path }, { signal: controller.signal });
  if (result.ok) throw new Error("Expected output failure");
  expect(result.error).toBeInstanceOf(AnalysisOutputError);
  expect(result.error.partialObservation).toBeUndefined();
});
