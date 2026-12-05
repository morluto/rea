import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { pythonPycFixture } from "../../../src/python/PythonPyc.fixture.js";
import { pythonPycLimit } from "../../../src/python/PythonPyc.errors.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

// The nested-code allowances are max_objects * max_depth, and no marshal
// fixture can spend them: each code object costs dozens of objects, so the
// object and depth budgets refuse first. The parser is therefore replaced
// here so the provider's real classification and projection run on the
// refusal it would raise.
const parser = vi.hoisted(() => ({ limit: undefined as unknown }));
vi.mock("../../../src/python/PythonPycParser.js", () => ({
  parsePythonPyc: () => {
    throw parser.limit;
  },
}));

const { createPythonPycService } =
  await import("../../../src/composition/pythonPyc.js");

describe("pyc nested-code limits", () => {
  it.each(["nested_code_steps", "nested_code_references"] as const)(
    "reports %s as a product of two controls, not one range",
    async (name) => {
      parser.limit = pythonPycLimit(
        name,
        4096,
        "Nested code walk is too large.",
      );
      const root = await createTestTempDirectory("rea-pyc-nested-limit-");
      const path = join(root, "sample.pyc");
      await writeFile(path, pythonPycFixture("py311"));
      const refused = await createPythonPycService().inspect({
        path,
        max_objects: 64,
        max_depth: 64,
      });
      if (refused.ok) throw new Error(`Expected ${name} refusal`);
      const { details, remediation } = projectAnalysisError(refused.error);
      expect(details).toMatchObject({
        resource: "memory",
        related_parameters: ["max_objects", "max_depth"],
      });
      expect(details).not.toHaveProperty("limit");
      // The product is max_objects * max_depth, so each control contributes.
      expect(remediation?.action).toContain(
        "This allowance is the product of max_objects 64 (maximum 65536) * max_depth 64 (maximum 256).",
      );
      // The walk stopped at the first excess, so its spend is not a
      // requirement the refusal may report.
      expect(remediation?.action).not.toContain("This walk needs");
      expect(remediation?.action).not.toContain("4097");
      expect(remediation?.action).toContain("Raise max_objects above 64");
      expect(remediation?.action).toContain("Raise max_depth above 64");
    },
  );

  it("does not advise raising a control already at its maximum", async () => {
    parser.limit = pythonPycLimit(
      "nested_code_steps",
      256 * 65536,
      "Nested code walk is too large.",
      256 * 65536 + 1,
    );
    const root = await createTestTempDirectory("rea-pyc-nested-limit-max-");
    const path = join(root, "sample.pyc");
    await writeFile(path, pythonPycFixture("py311"));
    const refused = await createPythonPycService().inspect({
      path,
      max_objects: 65536,
      max_depth: 256,
    });
    if (refused.ok) throw new Error("Expected nested_code_steps refusal");
    const { remediation } = projectAnalysisError(refused.error);
    expect(remediation?.action).toContain(
      "max_objects is at this operation's maximum of 65536",
    );
    expect(remediation?.action).toContain(
      "max_depth is at this operation's maximum of 256",
    );
    expect(remediation?.action).not.toContain("Raise max_objects");
    expect(remediation?.action).not.toContain("Raise max_depth");
  });
});
