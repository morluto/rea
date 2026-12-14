import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  exportEvidenceBundleCommand,
  publishEvidenceDelivery,
} from "../../../src/application/EvidenceBundleCommands.js";
import {
  createEvidenceBundle,
  serializeEvidenceBundle,
} from "../../../src/domain/evidenceBundle.js";
import { projectAnalysisError } from "../../../src/domain/analysisErrorProjection.js";
import { redactExplicitFailure } from "../../../src/domain/explicitSensitiveFailure.js";
import { ArtifactResourceScope } from "../../../src/resources/ArtifactResourceScope.js";
import { writeTextParts } from "../../../src/resources/TextFileWrite.js";
import { OwnedStagedOutput } from "../../../src/filesystem/OwnedStagedOutput.js";
import { analysisViewCaptureEvidence } from "../../fixtures/analysisView.js";
import { createApplicationMcpHarness } from "../../fixtures/applicationMcpHarness.js";
import { parseMcpToolError } from "../../fixtures/mcpToolError.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";

const fault = vi.hoisted(() => ({
  linkCode: "",
  stagingCode: "",
  linkCalls: 0,
  raceDestination: false,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    mkdtemp: async (...args: Parameters<typeof fs.mkdtemp>) => {
      if (fault.stagingCode)
        throw Object.assign(new Error("injected staging failure"), {
          code: fault.stagingCode,
        });
      return fs.mkdtemp(...args);
    },
    link: async (...args: Parameters<typeof fs.link>) => {
      fault.linkCalls += 1;
      if (fault.raceDestination)
        await fs.writeFile(args[1], "concurrent output");
      if (fault.linkCode)
        throw Object.assign(new Error("injected link failure"), {
          code: fault.linkCode,
        });
      return fs.link(...args);
    },
  };
});
afterEach(() => {
  Object.assign(fault, {
    linkCode: "",
    stagingCode: "",
    linkCalls: 0,
    raceDestination: false,
  });
  vi.restoreAllMocks();
});

const publicationCodes = [
  "EPERM",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EXDEV",
] as const;

it.each(publicationCodes)(
  "reports %s from the CLI export command without changing its destination",
  async (code) => {
    const root = await createTestTempDirectory("rea-link-export-");
    const source = join(root, "source.json");
    const output = join(root, "out.json");
    await writeFile(source, serializeEvidenceBundle(createEvidenceBundle([])));
    fault.linkCode = code;
    const result = await exportEvidenceBundleCommand(source, output, false);
    if (result.ok) throw new Error("Expected publication refusal");
    const projected = projectAnalysisError(result.error);
    expect(projected).toMatchObject({
      code: "resource_constraint",
      category: "resource_constraint",
      retry_class: "change_first",
      retryable: false,
      details: {
        reason: "hardlink-publication-refused",
        system_code: code,
        path: output,
      },
    });
    expect(projected.remediation.action).toContain("hard-link");
    expect(projected.remediation.action).not.toContain("does not support");
    if (code === "EXDEV") {
      expect(projected.remediation.action).toContain("same filesystem");
      expect(projected.remediation.action).not.toContain("overwrite");
      expect(projected.details).not.toHaveProperty("related_parameters");
    } else {
      expect(projected.remediation.action).toContain("overwrite");
      expect(projected.details?.related_parameters).toContain("overwrite");
    }
    expect(await readdir(root)).toEqual(["source.json"]);
    expect(fault.linkCalls).toBe(1);
  },
);

it.each(publicationCodes)(
  "retains %s through cleanup retry and explicit redaction",
  async (code) => {
    const root = await createTestTempDirectory("rea-link-cleanup-");
    const output = join(root, "out.json");
    const resources = new ArtifactResourceScope();
    vi.spyOn(OwnedStagedOutput.prototype, "close").mockRejectedValueOnce(
      new Error("injected cleanup failure"),
    );
    fault.linkCode = code;
    try {
      const result = await writeTextParts(
        ["complete output"],
        output,
        false,
        resources,
      );
      if (result.ok) throw new Error("Expected publication refusal");
      const redacted = redactExplicitFailure(result.error, ["unrelated-value"]);
      expect(projectAnalysisError(redacted)).toMatchObject({
        code: "cleanup_incomplete",
        details: {
          reason: "hardlink-publication-refused",
          system_code: code,
          cleanup: "incomplete",
        },
      });
      expect(resources.hasPending).toBe(true);
      expect(
        (await readdir(root)).filter((name) => name.startsWith(".rea-write-")),
      ).toHaveLength(1);
      await resources.retryCleanup();
      expect(projectAnalysisError(redacted)).toMatchObject({
        code: "resource_constraint",
        retry_class: "change_first",
        retryable: false,
        details: { reason: "hardlink-publication-refused", system_code: code },
      });
      expect(projectAnalysisError(redacted).remediation.action).not.toContain(
        "overwrite",
      );
      const excluded = projectAnalysisError(
        redactExplicitFailure(result.error, [code]),
      );
      expect(excluded.details).not.toHaveProperty("system_code");
      expect(excluded.remediation.action).not.toContain(code);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await resources.close();
    }
  },
);

it.each(["EPERM", "ENOTSUP", "ENOSPC"])(
  "does not classify staging %s as a hard-link refusal",
  async (code) => {
    const root = await createTestTempDirectory("rea-link-stage-");
    const resources = new ArtifactResourceScope();
    fault.stagingCode = code;
    try {
      const result = await writeTextParts(
        ["output"],
        join(root, "out.json"),
        false,
        resources,
      );
      if (result.ok) throw new Error("Expected staging refusal");
      expect(projectAnalysisError(result.error)).toMatchObject({
        details: { reason: code === "ENOSPC" ? "storage-limit" : "io" },
      });
      expect(fault.linkCalls).toBe(0);
      expect(await readdir(root)).toEqual([]);
    } finally {
      await resources.close();
    }
  },
);

it("preserves concurrent output and permits explicit rename-based overwrite", async () => {
  const root = await createTestTempDirectory("rea-link-existing-");
  const output = join(root, "out.json");
  const resources = new ArtifactResourceScope();
  try {
    fault.raceDestination = true;
    const refused = await writeTextParts(
      ["new output"],
      output,
      false,
      resources,
    );
    if (refused.ok) throw new Error("Expected existing destination refusal");
    expect(projectAnalysisError(refused.error).details?.reason).toBe("exists");
    expect(await readFile(output, "utf8")).toBe("concurrent output");
    fault.raceDestination = false;
    fault.linkCode = "EPERM";
    fault.linkCalls = 0;
    expect(
      await writeTextParts(["replacement"], output, true, resources),
    ).toMatchObject({ ok: true });
    expect(fault.linkCalls).toBe(0);
    expect(await readFile(output, "utf8")).toBe("replacement");
    expect(await readdir(root)).toEqual(["out.json"]);
  } finally {
    await resources.close();
  }
});

it("offers only another destination when automatic Evidence delivery cannot publish", async () => {
  const root = await createTestTempDirectory("rea-link-delivery-");
  const complete = analysisViewCaptureEvidence();
  fault.linkCode = "EPERM";
  const result = await publishEvidenceDelivery({
    bundle: createEvidenceBundle([complete]),
    complete,
    delivered: complete,
    outputPath: join(root, "out.json"),
    operation: "inspect_analysis_view",
  });
  if (result.ok) throw new Error("Expected publication refusal");
  const projected = projectAnalysisError(result.error);
  expect(projected.details?.reason).toBe("hardlink-publication-refused");
  expect(projected.remediation.action).not.toContain("overwrite");
  expect(projected.details?.related_parameters).not.toContain("overwrite");
  expect(await readdir(root)).toEqual([]);
});

it.each(["EPERM", "EXDEV"])(
  "delivers %s recovery through the real MCP export binding",
  async (code) => {
    const root = await createTestTempDirectory("rea-link-mcp-");
    const path = join(root, "out.json");
    const { client } = await createApplicationMcpHarness();
    fault.linkCode = code;
    const { error } = parseMcpToolError(
      await client.callTool({
        name: "export_evidence_bundle",
        arguments: { path, overwrite: false },
      }),
    );
    expect(error).toMatchObject({
      code: "resource_constraint",
      retry_class: "change_first",
      retryable: false,
      details: {
        reason: "hardlink-publication-refused",
        system_code: code,
        path,
      },
    });
    expect(error.remediation.action.includes("overwrite")).toBe(
      code !== "EXDEV",
    );
    expect(await readdir(root)).toEqual([]);
  },
);
