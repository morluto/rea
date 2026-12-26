import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo, type UserInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import {
  absoluteCallerPath,
  appendCallerPath,
} from "../filesystem/callerPath.js";
import {
  environmentKey,
  snapshotEnvironment,
} from "../process/snapshotEnvironment.js";
import { decodeStrictUtf8 } from "../domain/strictUtf8.js";

/** An unresolved Hermes profile must not be configured as the default home. */
export class HermesClientPathError extends Error {
  constructor(
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "HermesClientPathError";
  }
}

const defaultDirectory = (
  home: string,
  platform: NodeJS.Platform,
  env: Readonly<NodeJS.ProcessEnv>,
): string => {
  const suffix = env.HERMES_DATA_DIR_SUFFIX ?? "";
  return platform === "win32"
    ? join(
        env.LOCALAPPDATA?.trim() || join(home, "AppData", "Local"),
        `hermes${suffix}`,
      )
    : appendCallerPath(home, `.hermes${suffix}`, platform);
};
const expandedDirectory = (
  home: string,
  platform: NodeJS.Platform,
  env: Readonly<NodeJS.ProcessEnv>,
): string | undefined => {
  const override = env.HERMES_HOME?.trim();
  if (!override) return undefined;
  const selected =
    platform === "win32" ? snapshotEnvironment(env, platform) : env;
  const lookup = (name: string) => selected[environmentKey(name, platform)];
  const variables = override.replace(
    /\$(\w+|\{[^}]*\})/gu,
    (match, variable: string) => {
      const key = variable.startsWith("{") ? variable.slice(1, -1) : variable;
      return lookup(key) ?? match;
    },
  );
  const expanded =
    platform === "win32"
      ? variables.replace(
          /%([^%]+)%/gu,
          (match, variable: string) => lookup(variable) ?? match,
        )
      : variables;
  if (expanded === "~") return home;
  if (
    expanded.startsWith("~/") ||
    (platform === "win32" && expanded.startsWith("~\\"))
  )
    return absoluteCallerPath(
      appendCallerPath(home, expanded.slice(2), platform),
      { platform },
    );
  if (expanded.startsWith("~")) {
    if (platform !== "win32") {
      const separator = expanded.indexOf("/");
      const username = expanded.slice(1, separator < 0 ? undefined : separator);
      let account: UserInfo<string>;
      try {
        account = userInfo();
      } catch {
        throw new HermesClientPathError(
          override,
          "Cannot resolve the OS account for this named Hermes home. Set an absolute HERMES_HOME before configuring Hermes.",
        );
      }
      if (account.username === username && isAbsolute(account.homedir))
        return separator < 0
          ? account.homedir
          : absoluteCallerPath(
              appendCallerPath(account.homedir, expanded.slice(separator + 1)),
            );
    }
    throw new HermesClientPathError(
      override,
      "Cannot resolve this named Hermes home. Set an absolute HERMES_HOME before configuring Hermes.",
    );
  }
  return absoluteCallerPath(expanded);
};
const physicalPath = (path: string): string => {
  let ancestor = absoluteCallerPath(path);
  const missing: string[] = [];
  try {
    while (true) {
      try {
        return join(realpathSync(ancestor), ...missing);
      } catch (cause: unknown) {
        if (
          !(cause instanceof Error) ||
          !("code" in cause) ||
          cause.code !== "ENOENT" ||
          dirname(ancestor) === ancestor ||
          basename(ancestor) === ".."
        )
          throw cause;
        if (lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink())
          throw cause;
        missing.unshift(basename(ancestor));
        ancestor = dirname(ancestor);
      }
    }
  } catch {
    throw new HermesClientPathError(
      path,
      "Cannot resolve the Hermes home root. Restore access to this path before configuring Hermes.",
    );
  }
};
const PROFILE_MARKERS = [
  "config.yaml",
  ".env",
  "SOUL.md",
  "profile.yaml",
  "auth.json",
  "state.db",
];
const RESERVED_PROFILES = new Set(["hermes", "test", "tmp", "root", "sudo"]);
const liveProfile = (path: string): boolean => {
  try {
    if (!statSync(path).isDirectory()) return false;
  } catch {
    return false;
  }

  const tombstone = appendCallerPath(
    dirname(path),
    `.deleted/${basename(path)}`,
  );
  try {
    if (statSync(tombstone, { throwIfNoEntry: false }) !== undefined)
      return false;
  } catch (cause: unknown) {
    throw new HermesClientPathError(
      tombstone,
      `Cannot check whether the saved Hermes profile was deleted. Restore access to ${tombstone} before configuring Hermes.`,
      { cause },
    );
  }

  return PROFILE_MARKERS.some((marker) => {
    try {
      const status = lstatSync(appendCallerPath(path, marker));
      return status.isFile() || status.isSymbolicLink();
    } catch {
      return false;
    }
  });
};

export const resolveHermesClientHome = (
  home: string,
  platform: NodeJS.Platform,
  env: Readonly<NodeJS.ProcessEnv>,
): string => {
  const native = defaultDirectory(home, platform, env);
  const root = expandedDirectory(home, platform, env) ?? native;
  if (basename(dirname(root)) === "profiles") return root;
  physicalPath(root);
  let name: string;
  try {
    name = decodeStrictUtf8(
      readFileSync(appendCallerPath(root, "active_profile")),
      "strip-signature",
    ).trim();
  } catch {
    return root;
  }
  if (name === "" || name === "default") return root;
  const canonical = name.toLowerCase();
  if (canonical === "default") return root;
  if (
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(canonical) ||
    RESERVED_PROFILES.has(canonical)
  )
    throw new HermesClientPathError(
      appendCallerPath(root, "active_profile"),
      `Invalid saved Hermes profile ${JSON.stringify(name)}. Run 'hermes profile use default' or repair active_profile.`,
    );
  const selected = appendCallerPath(root, `profiles/${canonical}`);
  if (!liveProfile(selected))
    throw new HermesClientPathError(
      selected,
      `Saved Hermes profile ${JSON.stringify(name)} is missing, deleted, or has no profile identity. Run 'hermes profile use default' or restore that profile before configuring it.`,
    );
  return selected;
};
