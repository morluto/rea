import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";

import { closedAfterTest } from "../../../tests/support/closedAfterTest.js";
import { createTestTempDirectory } from "../../../tests/fixtures/temporaryDirectory.js";
import { createMachoUnwindRangesService } from "../../composition/binaryDiagnostics/machoUnwindRanges.js";
import { machoFunctionStartsUniversal } from "./MachoFunctionStarts.fixture.js";
import {
  ARM64_UNWIND,
  arm64UnwindImage,
  machoUnwindImage,
  unwindInfoSection,
  x64UnwindImage,
} from "./MachoUnwindRanges.fixture.js";

const inspect = async (bytes: Buffer, input: Record<string, unknown> = {}) => {
  const path = join(
    await createTestTempDirectory("rea-macho-unwind-ranges-"),
    "program",
  );
  await writeFile(path, bytes);
  const service = closedAfterTest(createMachoUnwindRangesService());
  return service.inspect({ path, ...input });
};

it("records the selected slice and the section's file range as Evidence", async () => {
  const universal = machoFunctionStartsUniversal(
    arm64UnwindImage(),
    x64UnwindImage(),
  );
  const result = await inspect(universal, { architecture: "x86_64" });
  if (!result.ok) throw result.error;
  expect(result.value).toMatchObject({
    confidence: "observed",
    operation: "inspect_macho_unwind_ranges",
    subject: {
      identity: { format: "mach-o-universal", architecture: "x86_64" },
    },
    normalized_result: { coverage: { status: "complete", total_functions: 4 } },
  });
  const start = 0x5000 + 0x2000;
  expect(result.value.locations).toContainEqual({
    kind: "file-offset-range",
    start,
    end:
      start +
      (
        result.value.normalized_result as {
          readonly unwind_info: { readonly size: number };
        }
      ).unwind_info.size,
  });
});

it("applies the slice selection rules of the other Mach-O readers", async () => {
  const thin = await inspect(arm64UnwindImage(), { architecture: "arm64" });
  if (thin.ok) throw new Error("Expected a thin-image architecture refusal");
  expect(thin.error).toMatchObject({
    _tag: "AnalysisInputError",
    issues: [{ path: ["architecture"] }],
  });
  const universal = machoFunctionStartsUniversal(
    arm64UnwindImage(),
    x64UnwindImage(),
  );
  const unselected = await inspect(universal);
  if (unselected.ok) throw new Error("Expected a missing architecture refusal");
  expect(unselected.error).toMatchObject({
    _tag: "AnalysisInputError",
    issues: [{ path: ["architecture"] }],
  });
});

it("reports the measured entry count when max_entries is too small", async () => {
  const refused = await inspect(arm64UnwindImage(), { max_entries: 5 });
  if (refused.ok) throw new Error("Expected a max_entries refusal");
  expect(refused.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    resource: "capacity",
    limit: {
      control_kind: "parameter",
      parameter: "max_entries",
      effective_value: 5,
      required_value: 10,
      default_value: 2_097_152,
    },
  });
  const raised = await inspect(arm64UnwindImage(), { max_entries: 10 });
  expect(raised.ok).toBe(true);
});

it("reports a read allowance refusal as an adjustable limit", async () => {
  const refused = await inspect(arm64UnwindImage(), { max_file_bytes: 64 });
  if (refused.ok) throw new Error("Expected a read allowance refusal");
  expect(refused.error).toMatchObject({
    _tag: "AnalysisResourceConstraintError",
    limit: { parameter: "max_file_bytes" },
  });
});

it.each([
  [
    "foreign bytes",
    () => Buffer.from("not a macho image, just text!!"),
    "unrecognized",
  ],
  [
    "an unsupported version",
    () => machoUnwindImage(unwindInfoSection({ ...ARM64_UNWIND, version: 2 })),
    "unsupported",
  ],
  [
    "a section shorter than its header",
    () => arm64UnwindImage({ sectionBytes: 20 }),
    "truncated",
  ],
  [
    "a page outside the section",
    () => {
      const section = unwindInfoSection(ARM64_UNWIND);
      section.writeUInt32LE(0x10000, section.readUInt32LE(20) + 4);
      return machoUnwindImage(section);
    },
    "malformed",
  ],
])(
  "reports %s as a target failure without partial ranges",
  async (_name, bytes, kind) => {
    const refused = await inspect(bytes());
    if (refused.ok) throw new Error("Expected a target failure");
    expect(refused.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind, format: "macho" },
    });
    expect(refused.error.partialObservation).toMatchObject({
      kind: "file-snapshot-hash",
    });
  },
);
