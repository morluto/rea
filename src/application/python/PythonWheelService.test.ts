import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { ok } from "../../domain/result.js";
import { PythonWheelService } from "./PythonWheelService.js";
import type { PythonWheel } from "../../domain/python/wheel.js";

const identity = {
  id: "fixture-python-wheel",
  name: "Source-owned wheel reader seam",
  version: "1",
};
const report: PythonWheel = {
  artifact: {
    path: "/artifacts/demo_pkg-1.0-py3-none-any.whl",
    sha256: "a".repeat(64),
    bytes: 64,
  },
  filename: {
    distribution: "demo_pkg",
    version: "1.0",
    build: null,
    python_tags: ["py3"],
    abi_tags: ["none"],
    platform_tags: ["any"],
  },
  dist_info: "demo_pkg-1.0.dist-info",
  metadata: null,
  wheel: null,
  entry_points: [],
  record: {
    source: { path: "demo_pkg-1.0.dist-info/RECORD", bytes: 12 },
    rows: 1,
    rows_without_member: [],
    rows_without_member_omitted: 0,
    signature_members: [],
  },
  record_states: {
    verified: 0,
    hash_mismatch: 0,
    size_mismatch: 0,
    no_hash: 1,
    unsupported_algorithm: 0,
    not_listed: 0,
    record_signature: 0,
    not_verified: 0,
  },
  top_level: [],
  contents: [
    {
      name: "demo_pkg-1.0.dist-info/RECORD",
      path: "demo_pkg-1.0.dist-info/RECORD",
      uncompressed_size: 12,
      compressed_size: 12,
      role: "dist-info",
      encrypted: false,
      record: "no-hash",
    },
  ],
  coverage: {
    status: "complete",
    entries: 1,
    examined_metadata_bytes: 12,
    verified_bytes: 0,
  },
  limitations: [
    "This workflow reads the wheel ZIP and its .dist-info metadata without installing, importing, or executing the package, resolving dependencies, or contacting an index.",
  ],
};

const serviceOver = (
  inspect: ConstructorParameters<typeof PythonWheelService>[0]["inspect"],
) => new PythonWheelService({ close: async () => {}, identity, inspect });

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "demo.whl",
    serviceOver,
    "/artifacts/demo\0.whl",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    serviceOver,
  );
  expect(evidence).toMatchObject({
    operation: "inspect_python_wheel",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it.each([
  [
    "hashed more than max_verified_bytes",
    { coverage: { ...report.coverage, verified_bytes: 2 } },
    { max_verified_bytes: 1 },
  ],
  [
    "decoded a member larger than max_metadata_bytes",
    {},
    { max_metadata_bytes: 11 },
  ],
  [
    "counts RECORD states for a different number of members",
    { record_states: { ...report.record_states, verified: 1 } },
    {},
  ],
] as const)(
  "refuses a provider report that %s",
  async (_label, change, selection) => {
    const result = await serviceOver(async () =>
      ok({ ...report, ...change }),
    ).inspect({ path: report.artifact.path, ...selection });
    expect(result.ok).toBe(false);
  },
);
