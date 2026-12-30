import { join } from "node:path";

/**
 * Use the checkpoint fixture's private paths and default Ghidra analysis inputs.
 * @param {Readonly<NodeJS.ProcessEnv>} environment
 * @param {string} root
 */
export function ghidraCheckpointEnvironment(environment, root) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {
    ...environment,
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_DATA_HOME: join(root, "data"),
    TMPDIR: join(root, "runtime"),
    JDK_JAVA_OPTIONS: `-Duser.home=${root}`,
    REA_ANALYSIS_PROVIDER: "ghidra",
    REA_GHIDRA_CHECKPOINT_DIR: join(root, "checkpoints"),
  };
  for (const name of [
    "REA_GHIDRA_PROJECT_PATH",
    "REA_GHIDRA_PROGRAM_NAME",
    "REA_GHIDRA_SEED_FILE",
    "REA_GHIDRA_NATIVEAOT_JAR",
    "REA_GHIDRA_LANGUAGE_ID",
    "REA_GHIDRA_COMPILER_SPEC_ID",
    "REA_GHIDRA_DISABLED_ANALYZERS",
    "REA_GHIDRA_ENABLED_ANALYZERS",
    "REA_GHIDRA_ANALYZER_OPTIONS",
  ])
    delete env[name];
  return env;
}
