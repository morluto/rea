import { opaqueAdmissionCancellationCases } from "../../../tests/fixtures/analysisAdmissionCancellation.js";
import { fileIdentity } from "../../../tests/fixtures/evidenceSubject.js";
import { expect, it } from "vitest";
import { PeResourcesService } from "./PeResourcesService.js";
import { PE_RESOURCES_PROVIDER } from "../../domain/investigationProviders.js";
import { peResourceReportFixture } from "../../../tests/fixtures/binaryDiagnostics/peResources.js";
import { ok } from "../../domain/result.js";
import { AnalysisOutputError } from "../../domain/analysisErrorCore.js";

const path = "/fixtures/example.exe";
const parsed = await peResourceReportFixture();
const inspect = (report: typeof parsed) =>
  new PeResourcesService({
    identity: PE_RESOURCES_PROVIDER,
    inspect: async () => ok(report),
  }).inspect({ path });

it.each([
  "outside-range",
  "wrong-coverage",
  "bad-icon-reference",
  "mismatched-directory-path",
  "outside-directory-entry",
  "outside-directory-name",
])(
  "rejects invalid provider output before creating Evidence: %s",
  async (problem) => {
    const report = structuredClone(parsed);
    if (problem === "outside-range")
      report.resources[0]!.payload.location.offset = report.artifact.bytes;
    if (problem === "wrong-coverage") report.coverage.resources = 99;
    if (problem === "bad-icon-reference")
      report.icon_groups[0]!.images[0]!.candidate_resource_indices = [999];
    if (problem === "mismatched-directory-path")
      report.directories[1]!.path = [];
    if (problem === "outside-directory-entry")
      report.directories[1]!.entry_locations[0] = {
        offset: report.artifact.bytes,
        bytes: 8,
      };
    if (problem === "outside-directory-name") {
      const directory = report.directories.find(
        (item) => item.path[1]?.kind === "name",
      );
      const identity = directory?.path[1];
      if (directory === undefined || identity?.kind !== "name")
        throw new Error("Missing named directory fixture");
      directory.path[1] = {
        ...identity,
        location: { offset: report.artifact.bytes, bytes: 2 },
      };
    }
    expect(await inspect(report)).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  },
);

it.each([
  ["i386 PE32", 0x014c, "pe32", "x86"],
  ["AMD64 PE32+", 0x8664, "pe32-plus", "x86_64"],
  ["ARM PE32", 0x01c0, "pe32", "arm"],
  ["Thumb PE32", 0x01c2, "pe32", "arm"],
  ["ARMNT PE32", 0x01c4, "pe32", "arm"],
  ["ARM64 PE32+", 0xaa64, "pe32-plus", "arm64"],
  ["AMD64 machine with PE32 magic", 0x8664, "pe32", null],
  ["i386 machine with PE32+ magic", 0x014c, "pe32-plus", null],
  ["ReadyToRun Linux override", 0x8664 ^ 0x7b79, "pe32-plus", null],
  ["unknown machine", 0x01f0, "pe32", null],
] as const)(
  "names the subject architecture from the COFF machine: %s",
  async (_case, machine, format, architecture) => {
    const report = structuredClone(parsed);
    report.machine = machine;
    report.format = format;
    const result = await inspect(report);
    if (!result.ok) throw result.error;
    expect(fileIdentity(result.value.subject).architecture ?? null).toBe(
      architecture,
    );
  },
);

it("retains the selected path and rejects a changed path even on late cancellation", async () => {
  const accepted = await inspect(structuredClone(parsed));
  if (!accepted.ok) throw accepted.error;
  expect(accepted.value.parameters).toMatchObject({ path });
  const malformed = structuredClone(parsed);
  malformed.artifact.path = "/other.exe";
  expect(await inspect(malformed)).toMatchObject({
    ok: false,
    error: { _tag: "AnalysisOutputError" },
  });
  const outputController = new AbortController();
  const invalid = await new PeResourcesService({
    identity: PE_RESOURCES_PROVIDER,
    inspect: () => {
      outputController.abort();
      return Promise.resolve(ok(malformed));
    },
  }).inspect({ path }, { signal: outputController.signal });
  expect(invalid.ok).toBe(false);
  if (!invalid.ok) expect(invalid.error).toBeInstanceOf(AnalysisOutputError);
});

opaqueAdmissionCancellationCases(
  (inspect) =>
    new PeResourcesService({ identity: PE_RESOURCES_PROVIDER, inspect }),
);
