/**
 * Build the child environment for verifiers that select Ghidra and disable Hopper.
 * @param {{ installDir: string, javaHome: string }} installation
 * @param {string} runtime
 * @param {string} runId
 */
export function ghidraOnlyVerifierEnvironment(installation, runtime, runId) {
  /** @type {NodeJS.ProcessEnv} */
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
  return env;
}
