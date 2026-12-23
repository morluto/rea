import { expectInvalidInspectionInputs } from "../../../tests/support/expectInvalidInspectionInputs.js";
import { lateCancellationEvidence } from "../../../tests/support/lateCancellationEvidence.js";
import { expect, it } from "vitest";
import { ManagedFeatureInventoryService } from "./ManagedFeatureInventoryService.js";
import type { ManagedFeatureInventory } from "../../domain/managed/managedFeatureInventory.js";

const identity = {
  id: "fixture-managed-feature-inventory",
  name: "Source-owned feature inventory seam",
  version: "1",
};

const site = {
  method: "Demo.Program.Main",
  method_token: "0x06000002",
  il_offset: 0,
};

const report: ManagedFeatureInventory = {
  artifact: { path: "/artifacts/App.dll", sha256: "a".repeat(64), bytes: 4096 },
  enums: [
    {
      type: "Demo.Mode",
      token: "0x02000001",
      underlying_type: "i4",
      kind_name: true,
      members: [{ name: "Advanced", value: "5" }],
      argument_sites: 1,
    },
  ],
  enum_arguments: [
    {
      enum: "Demo.Mode",
      defined_here: true,
      value: "5",
      member: "Advanced",
      callee: "Demo.Program.Use",
      parameter: 0,
      ...site,
    },
  ],
  guid_literals: [
    { value: "44eca225-98f6-489c-b97a-03163e83ce7e", ...site, il_offset: 13 },
  ],
  coverage: { status: "complete", methods: 2, undecoded_methods: 0 },
  limitations: [],
};

const serviceReturning = (value: ManagedFeatureInventory) =>
  new ManagedFeatureInventoryService({
    close: async () => {},
    identity,
    inspect: async () => ({ ok: true, value }),
  });

it("rejects relative paths, extra arguments, and NUL paths before reading", async () => {
  await expectInvalidInspectionInputs(
    report,
    "App.dll",
    (inspect) =>
      new ManagedFeatureInventoryService({
        close: async () => {},
        identity,
        inspect,
      }),
    "/artifacts/App\0.dll",
  );
});

it("retains completed Evidence and caller selections on late cancellation", async () => {
  const evidence = await lateCancellationEvidence(
    report,
    { source: "caller-request", operation: "cancel" },
    (inspect) =>
      new ManagedFeatureInventoryService({
        close: async () => {},
        identity,
        inspect,
      }),
  );
  expect(evidence).toMatchObject({
    operation: "inventory_managed_features",
    parameters: { path: report.artifact.path },
    normalized_result: report,
  });
});

it("refuses a report with more rows than the caller allowed", async () => {
  const result = await serviceReturning(report).inspect({
    path: report.artifact.path,
    max_entries: 2,
  });
  expect(result.ok).toBe(false);
  const admitted = await serviceReturning(report).inspect({
    path: report.artifact.path,
    max_entries: 3,
  });
  expect(admitted.ok).toBe(true);
});
