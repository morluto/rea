import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { parseFrame, text } from "./mcp-idle-protocol.mjs";

export const IDLE_RELEASE_ENV = "REA_MCP_IDLE_RELEASE_MS";
export const IDLE_CACHE_DIR_ENV = "REA_MCP_IDLE_CACHE_DIR";
export const MAX_IDLE_RELEASE_MS = 2_147_483_647;

const CACHE_FORMAT = 2;

export const parseIdleReleaseMs = (raw) => {
  const text = raw?.trim() ?? "";
  if (text === "" || text === "0") return { enabled: false };
  if (!/^[1-9]\d*$/.test(text))
    return {
      enabled: false,
      warning: `Ignoring ${IDLE_RELEASE_ENV}=${JSON.stringify(raw)}: expected a positive whole number of milliseconds.`,
    };
  const milliseconds = Number(text);
  if (milliseconds > MAX_IDLE_RELEASE_MS)
    return {
      enabled: false,
      warning: `Ignoring ${IDLE_RELEASE_ENV}=${text}: the largest supported value is ${MAX_IDLE_RELEASE_MS}.`,
    };
  return { enabled: true, milliseconds };
};

export const defaultIdleCacheDirectory = (
  environment,
  platform = process.platform,
) => {
  const override = environment[IDLE_CACHE_DIR_ENV]?.trim();
  if (override) return resolve(override);
  const home = environment.HOME || environment.USERPROFILE || homedir();
  const root =
    platform === "win32"
      ? environment.LOCALAPPDATA || join(home, "AppData", "Local")
      : platform === "darwin"
        ? join(home, "Library", "Caches")
        : environment.XDG_CACHE_HOME || join(home, ".cache");
  return join(root, "rea", "mcp-idle-front");
};

export class IdleCatalog {
  constructor(directory, backend, sessionShape, writeStderr) {
    this.writeStderr = writeStderr;
    this.handshake = sessionShape.handshake;
    this.initialize = undefined;
    this.lists = {};
    this.file = join(directory, `${cacheKey(backend, sessionShape)}.json`);
    try {
      const stored = JSON.parse(readFileSync(this.file, "utf8"));
      if (
        stored?.version === CACHE_FORMAT &&
        (stored.initialize === undefined ||
          validCacheEntry(stored.initialize)) &&
        stored.lists !== null &&
        typeof stored.lists === "object" &&
        !Array.isArray(stored.lists) &&
        Object.values(stored.lists).every(validCacheEntry)
      ) {
        this.initialize = stored.initialize;
        this.lists = stored.lists;
      }
    } catch {}
  }

  save() {
    const file = this.file;
    const staging = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(
        staging,
        JSON.stringify({
          version: CACHE_FORMAT,
          initialize: this.initialize,
          lists: this.lists,
        }),
        { mode: 0o600 },
      );
      renameSync(staging, file);
    } catch (failure) {
      this.writeStderr(
        `rea: could not update the MCP catalog cache: ${text(failure)}\n`,
      );
    }
  }
}

const validCacheEntry = (value) => {
  if (typeof value !== "string") return false;
  const result = parseFrame(value);
  return result !== undefined && !Array.isArray(result);
};

const cacheKey = (backendSpec, sessionShape) => {
  const configuration = Object.entries(backendSpec.env)
    .filter(([name]) => /^(REA|MCP)_/.test(name) && name !== IDLE_RELEASE_ENV)
    .sort(([left], [right]) => left.localeCompare(right));
  const identity = {
    command: backendSpec.command,
    args: backendSpec.args,
    packages: backendSpec.args.map(packageIdentityOf),
    configuration,
    handshake: sessionShape?.handshake,
    protocolVersion: sessionShape?.protocolVersion,
    capabilities: sessionShape?.capabilities,
  };
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 32);
};

const packageIdentityOf = (argument) => {
  try {
    if (!statSync(argument).isFile()) return null;
  } catch {
    return null;
  }
  for (
    let directory = dirname(resolve(argument));
    ;
    directory = dirname(directory)
  ) {
    const manifest = join(directory, "package.json");
    if (existsSync(manifest)) {
      const { name, version } = JSON.parse(readFileSync(manifest, "utf8"));
      return `${name}@${version}`;
    }
    if (dirname(directory) === directory) return null;
  }
};
