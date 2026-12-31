import { unknownTarget } from "../../domain/targetIdentity.js";
import { expect, it } from "vitest";
import { AndroidAnalysisService } from "./AndroidAnalysisService.js";
import type { AndroidAnalysisPort } from "../../ports/android/AndroidAnalysisPort.js";
import { projectAnalysisError } from "../../domain/analysisErrorProjection.js";
import { createEvidence } from "../../domain/evidence.js";
import { ok } from "../../domain/result.js";
import { InvestigationRecords } from "../investigation/InvestigationRecords.js";
import { createAnalysisProfile } from "../../domain/analysisProfile.js";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { createAnalysisExecution } from "../../ports/AnalysisProvider.js";
import { ANDROID_CLASS_SEARCH_PAGE } from "../../domain/android/androidAnalysis.js";

const provider = { id: "fixture", name: "Fixture", version: "1" };
const profile = createAnalysisProfile(provider, { inventory: "classes" });
const relationshipCoverage = {
  status: "unknown",
  reason: "Class search does not inspect calls",
  limited_directions: ["callers", "callees"] as ["callers", "callees"],
} as const;

const androidPort = (
  execute: AndroidAnalysisPort["execute"],
): AndroidAnalysisPort => ({
  async inspectAvailability() {
    throw new Error("Unexpected availability check");
  },
  async close() {},
  execute,
});

const selectedApk = async () => {
  const path = join(
    await createTestTempDirectory("rea-android-evidence-"),
    "selected.apk",
  );
  await writeFile(
    path,
    Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]),
  );
  return path;
};

it.each(["omitted", "null", "explicit"] as const)(
  "preserves Android producer provenance and %s subject through completion",
  async (subjectKind) => {
    const path = await selectedApk();
    const source = createEvidence(unknownTarget("not-observed"), provider, {
      operation: "read_dex",
      parameters: {},
      result: { inventory: true },
    });
    const explicit = {
      path: join(dirname(path), "provider.dex"),
      sha256: "b".repeat(64),
      format: "file" as const,
    };
    for (const cancelled of [false, true]) {
      const controller = new AbortController();
      const reason = { requested: "stop after observation" };
      const service = new AndroidAnalysisService(
        androidPort(async () => {
          if (cancelled) controller.abort(reason);
          return ok(
            createAnalysisExecution({ classes: ["Example"] }, provider, {
              analysisProfile: profile,
              relationshipCoverage,
              sourceEvidence: [source],
              rawResult: { complete: true },
              ...(subjectKind === "omitted"
                ? {}
                : { subject: subjectKind === "null" ? null : explicit }),
            }),
          );
        }),
      );
      const result = await service.execute(
        "search_android_classes",
        { path, query: "Example" },
        { signal: controller.signal },
      );
      expect(result.ok).toBe(!cancelled);
      if (!result.ok) {
        expect(result.error._tag).toBe("AnalysisCancelledError");
        expect(result.error.cause).toBe(reason);
      }
      const evidence = result.ok
        ? result.value
        : result.error.partialObservation;
      expect(evidence).toMatchObject({
        analysis_profile: profile,
        relationship_coverage: relationshipCoverage,
        evidence_links: [source.evidence_id],
        normalized_result: { classes: ["Example"] },
        raw_result: { complete: true },
        parameters: { path, query: "Example" },
        subject:
          subjectKind === "null"
            ? { identity: { kind: "unknown", reason: "not-observed" } }
            : { local_path: subjectKind === "omitted" ? path : explicit.path },
      });
    }
  },
);

it("retains selector correction issues before target acquisition", async () => {
  const port = androidPort(async () => {
    throw new Error("Invalid selector reached provider");
  });
  const result = await new AndroidAnalysisService(port).execute(
    "inspect_android_class",
    {
      path: "/nonexistent.apk",
      class_name: "",
    },
  );
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(projectAnalysisError(result.error)).toMatchObject({
    code: "invalid_request",
    details: {
      issues: [{ path: ["class_name"], reason: "out_of_range", minimum: 1 }],
    },
  });
});

it("pages by default and links the complete stored search without adding a caller limit", async () => {
  const path = await selectedApk();
  const records = new InvestigationRecords();
  const service = new AndroidAnalysisService(
    androidPort(async (_, request) => {
      expect(request.input).toMatchObject({
        limit: ANDROID_CLASS_SEARCH_PAGE,
      });
      return ok({
        ...createAnalysisExecution({ matches: [] }, provider, {
          subject: {
            path: "/fixture/app.apk",
            sha256: "a".repeat(64),
            format: "apk",
            name: "Selected app",
          },
          rawResult: { complete: true },
          analysisProfile: profile,
          relationshipCoverage,
        }),
        searchRawSummary: { pages: 1 },
      });
    }),
    records.recordEvidence.bind(records),
  );
  const result = await service.execute("search_android_classes", {
    path,
    query: "",
  });
  if (!result.ok) throw result.error;
  const [source] = records.recordsForAnalysis();
  if (!source) throw new Error("Missing full search Evidence");
  expect(source.raw_result).toEqual({ complete: true });
  expect(source.subject).toMatchObject({
    local_path: "/fixture/app.apk",
    name: "Selected app",
  });
  expect(result.value.subject).toEqual(source.subject);
  expect(result.value.parameters).toEqual({ path, query: "" });
  expect(result.value.evidence_links).toEqual([source.evidence_id]);
  expect(result.value.analysis_profile).toEqual(profile);
  expect(result.value.relationship_coverage).toEqual(relationshipCoverage);
  expect(result.value.raw_result).toEqual({
    pages: 1,
    complete_evidence_id: source.evidence_id,
  });
});
