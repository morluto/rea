import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { VerifierFixture } from "./verifier-fixture.mjs";

/**
 * Open the plain workspace and allowlisted environment used by cross-target
 * Ghidra verifier lanes after prerequisite checks.
 * @param {string} prefix
 * @param {{ readonly installDir: string; readonly javaHome: string }} installation
 * @param {string} runId
 */
export async function openGhidraVerifierWorkspace(prefix, installation, runId) {
  const workspaceFixture = await VerifierFixture.open({
    prefix,
    // Ghidra children use the workspace as TMPDIR; a plain root admits them on every host.
    private: false,
  });
  const workspace = workspaceFixture.path;
  const runtime = join(workspace, "runtime");
  await mkdir(runtime);
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: runtime,
    REA_LOG_LEVEL: "silent",
    REA_ANALYSIS_PROVIDER: "ghidra",
    REA_PROCESS_RUN_ID: runId,
    GHIDRA_INSTALL_DIR: installation.installDir,
    JAVA_HOME: installation.javaHome,
    HOPPER_LAUNCHER_PATH: "/rea-unconfigured-deep-provider/hopper",
  };
  for (const setting of ["GHIDRA_HEADLESS_MAXMEM", "GHIDRA_MAXMEM"]) {
    if (process.env[setting] !== undefined) env[setting] = process.env[setting];
  }
  return { workspaceFixture, workspace, runtime, env };
}
