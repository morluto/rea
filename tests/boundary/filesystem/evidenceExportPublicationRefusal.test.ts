import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  exportEvidenceBundleCommand,
  importEvidenceBundleCommand,
} from "../../../src/application/EvidenceBundleCommands.js";
import { EVIDENCE_FORMAT_REVISION } from "../../../src/domain/evidenceFormat.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fault = vi.hoisted(() => ({ code: "ENOTSUP", method: "link" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const filesystem = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...filesystem,
    link: async (...args: Parameters<typeof filesystem.link>) => {
      if (fault.method === "link")
        throw Object.assign(new Error("injected hard-link refusal"), {
          code: fault.code,
        });
      return filesystem.link(...args);
    },
    rename: async (...args: Parameters<typeof filesystem.rename>) => {
      if (fault.method === "rename")
        throw Object.assign(new Error("injected rename refusal"), {
          code: fault.code,
        });
      return filesystem.rename(...args);
    },
  };
});

const prepare = async () => {
  const root = await createTestTempDirectory("rea-export-link-refusal-");
  const source = join(root, "source.json");
  const output = join(root, "out.json");
  await writeFile(
    source,
    JSON.stringify({
      evidence_format: EVIDENCE_FORMAT_REVISION,
      artifacts: [],
      providers: [],
      environments: [],
      scenarios: [],
      captures: [],
      unknowns: [],
      records: [],
    }),
  );
  return { root, source, output };
};

it.each(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV"])(
  "retains a refused hard link (%s) and exposes an executable recovery",
  async (code) => {
    Object.assign(fault, { code, method: "link" });
    const { root, source, output } = await prepare();
    const result = await exportEvidenceBundleCommand(source, output, false);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("Expected hard-link refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "execution_failure",
      retry_class: "change_first",
      details: {
        operation: "write",
        reason: "hard-link-refused",
        system_code: code,
        path: output,
      },
      remediation: { action: expect.stringMatching(/overwrite/u) },
    });
    expect(projected.message).toMatch(/hard link/u);
    expect(await readdir(root)).toEqual(["source.json"]);

    // Follow the recovery through the real rename path and consume its bundle.
    const recovered = await exportEvidenceBundleCommand(source, output, true);
    expect(recovered.ok).toBe(true);
    expect((await importEvidenceBundleCommand(output)).ok).toBe(true);
    expect(JSON.parse(await readFile(output, "utf8"))).toMatchObject({
      records: [],
    });
    expect((await readdir(root)).sort()).toEqual(["out.json", "source.json"]);
  },
);

it.each([
  { method: "link", code: "EIO", overwrite: false, reason: "io" },
  { method: "link", code: "EEXIST", overwrite: false, reason: "exists" },
  { method: "rename", code: "EPERM", overwrite: true, reason: "io" },
])("keeps $method $code outside hard-link recovery", async (scenario) => {
  Object.assign(fault, scenario);
  const { root, source, output } = await prepare();
  const result = await exportEvidenceBundleCommand(
    source,
    output,
    scenario.overwrite,
  );
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected publication refusal");
  const projected = projectAnalysisError(result.error);
  expect(projected.details).toMatchObject({ reason: scenario.reason });
  expect(projected.message).not.toMatch(/hard link/u);
  expect(await readdir(root)).toEqual(["source.json"]);
});
