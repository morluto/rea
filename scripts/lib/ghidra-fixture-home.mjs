import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { encodeJvmEnvironmentArgument } from "#dist/ghidra/GhidraJavaOptions.js";

/**
 * Environment overrides for a verifier's direct POSIX Ghidra launch, such as
 * `support/analyzeHeadless`. Ghidra then keeps its user settings
 * (`application.log`, `preferences`, `java_home.save`, `osgi/`), caches and
 * temporary files below `root`, as REA's own launcher does for its sessions,
 * and leaves the analysis user's Ghidra settings unchanged. The JVM reads
 * `user.home` from the account database rather than `HOME`, so the launch
 * also passes it through `JDK_JAVA_OPTIONS`, after any caller options.
 *
 * Put `root` inside the verifier's workspace so it is removed with it.
 * @param {string} root
 * @param {Readonly<NodeJS.ProcessEnv>} [environment] the launch's base environment
 */
export const ghidraFixtureHome = async (root, environment = process.env) => {
  const config = join(root, "config");
  const cache = join(root, "cache");
  const data = join(root, "data");
  const temporary = join(root, "tmp");
  await Promise.all(
    [config, cache, data, temporary].map((path) =>
      mkdir(path, { recursive: true, mode: 0o700 }),
    ),
  );
  const options = [`-Duser.home=${root}`, `-Djava.io.tmpdir=${temporary}`]
    .map(encodeJvmEnvironmentArgument)
    .join(" ");
  const callerOptions = environment.JDK_JAVA_OPTIONS?.trim();
  return {
    HOME: root,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    JDK_JAVA_OPTIONS: callerOptions ? `${callerOptions} ${options}` : options,
  };
};
