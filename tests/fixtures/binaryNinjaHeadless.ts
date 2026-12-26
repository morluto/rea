import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { elf } from "../../src/domain/binaryTarget.fixture.js";
import type { TestProcesses } from "../support/process/processFixture.js";
import type { TestWorkspace } from "../support/workspace/workspaceFixture.js";

const apiFixture = fileURLToPath(
  new URL(
    "../../bridge/binaryninja/test_rea_binaryninja_bridge.py",
    import.meta.url,
  ),
);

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
