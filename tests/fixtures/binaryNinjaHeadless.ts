import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

import { elf } from "../../src/domain/binaryTarget.fixture.js";
import {
  evidenceSemanticContent,
  type Evidence,
} from "../../src/domain/evidence.js";
import type { TestProcesses } from "../support/process/processFixture.js";
import type { TestWorkspace } from "../support/workspace/workspaceFixture.js";

const apiFixture = fileURLToPath(
  new URL(
    "../../bridge/binaryninja/test_rea_binaryninja_bridge.py",
    import.meta.url,
  ),
);

export const expectHeadlessEvidenceParity = (
  direct: Evidence,
  mcp: Evidence,
  context: Evidence,
) => {
  expect(context).toMatchObject({
    operation: "health",
    parameters: { facet: "session-limitations" },
    provider: mcp.provider,
    subject: { identity: mcp.subject.identity },
    analysis_profile: mcp.analysis_profile,
    normalized_result: { limitations: context.limitations },
  });
  expect(context.limitations).toContainEqual(
    expect.stringContaining("license"),
  );
  const count = context.limitations.length;
  expect(direct.evidence_links).toEqual([]);
  expect(direct.limitations.slice(0, count)).toEqual(context.limitations);
  expect(mcp.evidence_id).not.toBe(direct.evidence_id);
  expect(evidenceSemanticContent(mcp)).toEqual({
    ...evidenceSemanticContent(direct),
    limitations: [
      ...direct.limitations.slice(count),
      expect.stringContaining(context.evidence_id),
    ],
    evidence_links: [context.evidence_id],
  });
};

export const createBinaryNinjaHeadlessFixture = async (
  workspace: TestWorkspace,
  processes: TestProcesses,
) => {
  const python = await processes.run(
    process.platform === "win32" ? "python" : "python3",
    ["-I", "-B", "-X", "utf8", "-c", "import sys; print(sys.executable)"],
  );
  if (python.exitCode !== 0) throw new Error(python.stderr);
  const pythonPath = python.stdout.trim();
  const bytes = elf(2, 1, 62, { type: 2 });
  const target = await workspace.write("fixture.elf", bytes);
  const installDir = workspace.path("Binary Ninja");
  const apiPackage = workspace.path("Binary Ninja", "python", "binaryninja");
  await workspace.write(
    "Binary Ninja/python/binaryninja/__init__.py",
    `from runpy import run_path
globals().update(run_path(${JSON.stringify(apiFixture)})["fixture_api"](__file__))
`,
  );
  return {
    target,
    bytes,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    apiPackage,
    events: () => readFile(workspace.path("Binary Ninja", "events"), "utf8"),
    environment: {
      HOME: workspace.home,
      USERPROFILE: workspace.home,
      XDG_CONFIG_HOME: workspace.path("xdg", "config"),
      XDG_CACHE_HOME: workspace.path("xdg", "cache"),
      BINARY_NINJA_INSTALL_DIR: installDir,
      REA_BINARY_NINJA_PYTHON: pythonPath,
      REA_LOG_LEVEL: "silent",
    },
  };
};
