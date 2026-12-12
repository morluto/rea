import { spawn as spawnProcess } from "node:child_process";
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

/**
 * Thin stdio front for `rea mcp`.
 *
 * MCP clients spawn one stdio server per session and keep it for the whole
 * session, even when no REA tool is ever called. Interactive clients do not
 * respawn a stdio server that exits, so the server cannot simply quit when
 * idle. This front stays connected to the client instead. It answers the
 * handshake (`initialize`, or the stateless `server/discover` probe) and
 * catalog listings from a per-user cache, starts the real
 * server (the backend) only when a request needs it, and stops the backend
 * again after a quiet period. Session state held by the backend, such as an
 * open target, ends when the backend is released.
 *
 * The front imports Node built-ins only and holds cached results as JSON
 * text, never as parsed objects, so an idle session costs one small Node
 * process instead of a full REA runtime.
 */

export const IDLE_RELEASE_ENV = "REA_MCP_IDLE_RELEASE_MS";
export const IDLE_CACHE_DIR_ENV = "REA_MCP_IDLE_CACHE_DIR";
/** Largest delay `setTimeout` honours; Node turns larger values into 1 ms. */
export const MAX_IDLE_RELEASE_MS = 2_147_483_647;

/**
 * Requests whose result is stable for one backend configuration and client
 * shape, mapped to the catalog kind whose `list_changed` invalidates them.
 * `server/discover` is the stateless handshake probe and has no such kind.
 */
const CACHED_KIND_BY_METHOD = new Map([
  ["server/discover", null],
  ["tools/list", "tools"],
  ["prompts/list", "prompts"],
  ["resources/list", "resources"],
  ["resources/templates/list", "resources"],
]);
const LIST_CHANGED_PATTERN =
  /^notifications\/(tools|prompts|resources)\/list_changed$/;
const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const FRONT_REQUEST_PREFIX = "rea-idle-front:";
/** REA drains running calls for up to 30 s after stdin EOF; allow a margin. */
const BACKEND_STOP_GRACE_MS = 35_000;
/** Bounds a child that never answers `initialize`; startup takes seconds. */
const BACKEND_HANDSHAKE_TIMEOUT_MS = 120_000;
/** Longest frame held while waiting for its newline, in UTF-16 code units. */
const MAX_FRAME_LENGTH = 64 * 1024 * 1024;
const INTERNAL_ERROR = -32_603;
/** Cache file layout: results are stored as JSON text. */
const CACHE_FORMAT = 2;

/**
 * Read the idle release delay. Unset, empty and `0` disable the front without
 * a warning; anything else that is not a decimal millisecond count within the
 * timer range disables it with a warning.
 */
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

/** Per-user cache directory; never a shared temporary directory. */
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

/**
 * Serve one MCP stdio session through the front. Resolves with the exit code
 * once the client has closed its input and the backend has stopped.
 */
export const runIdleFront = (options) => new IdleFront(options).run();

class IdleFront {
  /**
   * @param {{
   *   idleReleaseMs: number,
   *   backend: { command: string, args: readonly string[], env: NodeJS.ProcessEnv },
   *   cacheDirectory: string,
   *   input?: NodeJS.ReadableStream,
   *   output?: NodeJS.WritableStream,
   *   writeStderr?: (text: string) => void,
   *   spawn?: typeof spawnProcess,
   * }} options
   */
  constructor(options) {
    this.idleReleaseMs = options.idleReleaseMs;
    this.backendSpec = options.backend;
    this.cacheDirectory = options.cacheDirectory;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.writeStderr =
      options.writeStderr ?? ((text) => process.stderr.write(text));
    this.spawn = options.spawn ?? spawnProcess;

    this.backend = undefined;
    this.cache = undefined;
    /** Protocol version and capabilities the client announced; keys the cache. */
    this.sessionShape = undefined;
    /** Set only when the client uses the `initialize` handshake. */
    this.clientInitializeParams = undefined;
    this.loggingLevelParams = undefined;
    /** Client requests the backend has not answered: id key → { entryKey, backend }. */
    this.pendingClientRequests = new Map();
    /** Backend requests the client has not answered, by id key. */
    this.pendingBackendRequests = new Set();
    /** Lines received but not yet written to the backend. */
    this.queuedForwards = 0;
    this.forwardChain = Promise.resolve();
    /** List entries this session answered from the cache, to re-check later. */
    this.servedFromCache = new Map();
    this.idleTimer = undefined;
    this.clientClosed = false;
  }

  async run() {
    this.output.on("error", () => this.onClientGone());
    const inputDone = new Promise((done) => {
      readFrames(
        this.input,
        (line) => this.onClientLine(line),
        (failure) => {
          if (failure !== undefined) this.writeStderr(`${failure}\n`);
          done(failure === undefined ? 0 : 1);
        },
      );
    });
    const exitCode = await inputDone;
    this.clientClosed = true;
    await this.forwardChain;
    await this.stopBackend();
    return exitCode;
  }

  onClientGone() {
    this.clientClosed = true;
    this.input.destroy?.();
  }

  // ---- client → front ----------------------------------------------------

  onClientLine(line) {
    const message = parseFrame(line);
    if (message === undefined || Array.isArray(message)) {
      // Malformed frames and batches go to the backend, which owns the errors.
      this.forward(line, requestIdsOf(message));
      return;
    }
    if (isRequest(message)) {
      this.onClientRequest(message, line);
    } else if (isResponse(message)) {
      const key = idKey(message.id);
      if (!this.pendingBackendRequests.delete(key)) return;
      if (this.backendIsLive()) this.forward(line, []);
      else this.scheduleIdleRelease();
    } else if (message.method === "notifications/initialized") {
      // The front sends its own `initialized` after each backend handshake.
    } else if (this.backendIsLive() || this.queuedForwards > 0) {
      this.forward(line, []);
    }
  }

  onClientRequest(message, line) {
    const { method } = message;
    if (method === "initialize") {
      this.onClientInitialize(message);
      return;
    }
    if (method === "server/discover") {
      const meta = message.params?._meta ?? {};
      this.adoptSessionShape({
        protocolVersion: meta[META_PROTOCOL_VERSION],
        capabilities: meta[META_CLIENT_CAPABILITIES],
      });
    }
    if (method === "ping" && !this.backendIsLive()) {
      this.replyResult(message.id, {});
      return;
    }
    if (method === "logging/setLevel") {
      this.loggingLevelParams = message.params;
      if (!this.backendIsLive() && this.queuedForwards === 0) {
        this.replyResult(message.id, {});
        return;
      }
    }
    const entryKey = listEntryKey(message);
    if (entryKey !== undefined) {
      const kind = CACHED_KIND_BY_METHOD.get(method);
      const cached = this.cache?.lists[entryKey];
      if (cached !== undefined && !this.backendListChanged(kind)) {
        this.servedFromCache.set(entryKey, message);
        this.replyResultText(message.id, cached);
        return;
      }
    }
    this.forward(line, [message.id], entryKey);
  }

  onClientInitialize(message) {
    const params = message.params ?? {};
    this.clientInitializeParams = params;
    this.adoptSessionShape({
      protocolVersion: params.protocolVersion,
      capabilities: params.capabilities,
    });
    if (this.cache.initialize !== undefined) {
      this.replyResultText(message.id, this.cache.initialize);
      return;
    }
    this.enqueue(async () => {
      try {
        const backend = await this.ensureBackend();
        this.replyResult(message.id, backend.initializeResult);
      } catch (failure) {
        this.replyError(
          message.id,
          `REA backend failed to start: ${text(failure)}`,
        );
      }
    });
  }

  /** The first handshake fixes which cache file this session uses. */
  adoptSessionShape(shape) {
    if (this.cache !== undefined) return;
    this.sessionShape = shape;
    this.cache = this.loadCache();
  }

  // ---- forwarding -------------------------------------------------------

  /** Send one client line to the backend, starting it first when needed. */
  forward(line, requestIds, entryKey) {
    for (const id of requestIds)
      this.pendingClientRequests.set(idKey(id), {
        entryKey,
        backend: undefined,
      });
    this.enqueue(() =>
      this.ensureBackend()
        .then((backend) => {
          if (backend.state === "exited")
            throw new Error("it stopped before the request was sent");
          for (const id of requestIds) {
            const pending = this.pendingClientRequests.get(idKey(id));
            if (pending !== undefined) pending.backend = backend;
          }
          this.writeToBackend(backend, line);
        })
        .catch((failure) => {
          for (const id of requestIds) {
            this.pendingClientRequests.delete(idKey(id));
            this.replyError(id, `REA backend is unavailable: ${text(failure)}`);
          }
        }),
    );
  }

  /** Run backend work in arrival order; release waits until it is done. */
  enqueue(task) {
    this.queuedForwards += 1;
    this.cancelIdleRelease();
    this.forwardChain = this.forwardChain.then(task).finally(() => {
      this.queuedForwards -= 1;
      this.scheduleIdleRelease();
    });
  }

  async ensureBackend() {
    if (this.backend?.state === "stopping") await this.backend.exited;
    const backend = (this.backend ??= this.startBackend());
    await backend.ready;
    // A stateless client can fall back to `initialize` after its probe.
    if (
      this.clientInitializeParams !== undefined &&
      backend.initializeResult === undefined
    ) {
      backend.ready = this.initializeBackend(backend);
      backend.ready.catch(() => this.killBackend(backend));
      await backend.ready;
    }
    return backend;
  }

  startBackend() {
    const { command, args, env } = this.backendSpec;
    const child = this.spawn(command, args, {
      env,
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    const backend = {
      child,
      state: "starting",
      initializeResult: undefined,
      listChanged: new Set(),
      frontRequests: new Map(),
      nextFrontRequest: 1,
      ready: undefined,
      exited: undefined,
    };
    backend.exited = new Promise((done) => {
      let finished = false;
      const finish = (reason) => {
        if (finished) return;
        finished = true;
        this.onBackendExit(backend, reason);
        done();
      };
      child.once("error", (failure) => finish(failure));
      child.once("exit", (code, signal) =>
        finish(signal === null ? `exit code ${code}` : `signal ${signal}`),
      );
    });
    child.stdin.on("error", () => undefined); // a dead backend reports through exit
    readFrames(child.stdout, (line) => this.onBackendLine(backend, line));
    backend.ready = this.prepareBackend(backend);
    backend.ready.catch(() => this.killBackend(backend));
    return backend;
  }

  /**
   * Make a new backend usable. A client that used `initialize` gets the same
   * handshake replayed; a stateless client's requests carry their own
   * protocol facts and need none.
   */
  async prepareBackend(backend) {
    if (this.clientInitializeParams !== undefined)
      await this.initializeBackend(backend);
    backend.state = "live";
    void this.recheckServedLists(backend);
  }

  async initializeBackend(backend) {
    const initializeResult = await this.frontRequest(
      backend,
      "initialize",
      this.clientInitializeParams,
    );
    this.writeToBackend(backend, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    if (this.loggingLevelParams !== undefined)
      await this.frontRequest(
        backend,
        "logging/setLevel",
        this.loggingLevelParams,
      ).catch(
        // A level the backend rejects should not cost the client its session.
        (failure) =>
          this.writeStderr(
            `rea: backend refused logging/setLevel: ${text(failure)}\n`,
          ),
      );
    backend.initializeResult = initializeResult;
    if (this.cache !== undefined) {
      this.cache.initialize = JSON.stringify(initializeResult);
      this.saveCache();
    }
  }

  frontRequest(backend, method, params) {
    const id = `${FRONT_REQUEST_PREFIX}${backend.nextFrontRequest++}`;
    return new Promise((resolveRequest, rejectRequest) => {
      const timer = setTimeout(
        () => rejectRequest(new Error(`${method} timed out`)),
        BACKEND_HANDSHAKE_TIMEOUT_MS,
      );
      backend.frontRequests.set(id, {
        resolve: (result) => {
          clearTimeout(timer);
          resolveRequest(result);
        },
        reject: (failure) => {
          clearTimeout(timer);
          rejectRequest(failure);
        },
      });
      this.writeToBackend(backend, { jsonrpc: "2.0", id, method, params });
    });
  }

  /**
   * Listings answered from the cache came from an earlier backend. Compare
   * them with this backend and tell the client when the catalog moved.
   */
  async recheckServedLists(backend) {
    const changedKinds = new Set();
    for (const [entryKey, request] of this.servedFromCache) {
      const kind = CACHED_KIND_BY_METHOD.get(request.method);
      if (backend.listChanged.has(kind)) continue;
      let fresh;
      try {
        fresh = await this.frontRequest(
          backend,
          request.method,
          request.params,
        );
      } catch {
        return; // the backend went away; the next start checks again
      }
      const freshText = JSON.stringify(fresh);
      if (freshText === this.cache.lists[entryKey]) continue;
      this.cache.lists[entryKey] = freshText;
      if (kind !== null) changedKinds.add(kind);
    }
    this.servedFromCache.clear();
    if (changedKinds.size === 0) return;
    this.saveCache();
    for (const kind of changedKinds) this.notifyListChanged(kind);
  }

  // ---- backend → front ---------------------------------------------------

  onBackendLine(backend, line) {
    const message = parseFrame(line);
    if (message !== undefined && !Array.isArray(message)) {
      if (isResponse(message)) {
        const frontRequest = backend.frontRequests.get(message.id);
        if (frontRequest !== undefined) {
          backend.frontRequests.delete(message.id);
          if (message.error === undefined) frontRequest.resolve(message.result);
          else frontRequest.reject(new Error(text(message.error.message)));
          return;
        }
        this.recordClientResponse(backend, message);
      } else if (isRequest(message)) {
        this.pendingBackendRequests.add(idKey(message.id));
      } else {
        const changed = LIST_CHANGED_PATTERN.exec(message.method ?? "");
        if (changed !== null) backend.listChanged.add(changed[1]);
      }
    }
    this.writeToClient(line);
    this.scheduleIdleRelease();
  }

  recordClientResponse(backend, message) {
    const key = idKey(message.id);
    const pending = this.pendingClientRequests.get(key);
    if (pending === undefined) return;
    this.pendingClientRequests.delete(key);
    const { entryKey } = pending;
    if (entryKey === undefined || message.result === undefined) return;
    if (this.cache === undefined) return;
    const kind = CACHED_KIND_BY_METHOD.get(entryKey.split(" ", 1)[0]);
    // A listing after list_changed reflects this session only, not the baseline.
    if (backend.listChanged.has(kind)) return;
    this.cache.lists[entryKey] = JSON.stringify(message.result);
    this.saveCache();
  }

  onBackendExit(backend, reason) {
    const expected = backend.state === "stopping";
    backend.state = "exited";
    for (const request of backend.frontRequests.values())
      request.reject(new Error(`REA backend stopped (${reason})`));
    backend.frontRequests.clear();
    if (this.backend === backend) this.backend = undefined;
    this.cancelIdleRelease();
    // Requests this backend never answered get an error instead of silence.
    // Queued requests have no backend yet and go to the next one.
    for (const [key, pending] of this.pendingClientRequests) {
      if (pending.backend !== backend) continue;
      this.pendingClientRequests.delete(key);
      this.replyError(JSON.parse(key), `REA backend stopped (${text(reason)})`);
    }
    this.pendingBackendRequests.clear();
    if (!expected && !this.clientClosed)
      this.writeStderr(
        `rea: MCP backend stopped unexpectedly (${text(reason)})\n`,
      );
    // The client saw this backend's catalog changes; the cache holds the baseline.
    if (!this.clientClosed)
      for (const kind of backend.listChanged) this.notifyListChanged(kind);
  }

  // ---- idle release -----------------------------------------------------

  backendIsLive() {
    return this.backend !== undefined && this.backend.state !== "stopping";
  }

  backendListChanged(kind) {
    return this.backendIsLive() && this.backend.listChanged.has(kind);
  }

  isBusy() {
    return (
      this.queuedForwards > 0 ||
      this.pendingClientRequests.size > 0 ||
      this.pendingBackendRequests.size > 0
    );
  }

  scheduleIdleRelease() {
    this.cancelIdleRelease();
    if (this.backend?.state !== "live" || this.isBusy()) return;
    this.idleTimer = setTimeout(
      () => this.releaseIdleBackend(),
      this.idleReleaseMs,
    );
    this.idleTimer.unref();
  }

  cancelIdleRelease() {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }

  releaseIdleBackend() {
    this.idleTimer = undefined;
    if (this.backend?.state !== "live" || this.isBusy()) return;
    this.writeStderr(
      `rea: released idle MCP backend after ${this.idleReleaseMs} ms; the next request starts a new one\n`,
    );
    void this.stopBackend();
  }

  /** End the backend's input so it drains and exits; force it after a grace. */
  async stopBackend() {
    const backend = this.backend;
    if (backend === undefined) return;
    backend.state = "stopping";
    this.cancelIdleRelease();
    backend.child.stdin.end();
    const grace = setTimeout(
      () => this.killBackend(backend),
      BACKEND_STOP_GRACE_MS,
    );
    await backend.exited;
    clearTimeout(grace);
  }

  killBackend(backend) {
    if (backend.state !== "exited") backend.child.kill();
  }

  // ---- output -----------------------------------------------------------

  replyResult(id, result) {
    this.replyResultText(id, JSON.stringify(result));
  }

  /** Reply with a result that is already JSON text, without parsing it. */
  replyResultText(id, resultText) {
    this.writeToClient(
      `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultText}}`,
    );
  }

  replyError(id, message) {
    this.writeToClient(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: INTERNAL_ERROR, message },
      }),
    );
  }

  notifyListChanged(kind) {
    this.writeToClient(
      JSON.stringify({
        jsonrpc: "2.0",
        method: `notifications/${kind}/list_changed`,
      }),
    );
  }

  writeToClient(line) {
    if (this.output.destroyed || this.output.writableEnded) return;
    this.output.write(`${line}\n`);
  }

  writeToBackend(backend, message) {
    if (backend.state === "exited") return;
    const line =
      typeof message === "string" ? message : JSON.stringify(message);
    backend.child.stdin.write(`${line}\n`);
  }

  // ---- cache ------------------------------------------------------------
  // Cache files are small and touched a few times per session. Synchronous
  // calls keep libuv's thread pool, about 34 MB on Windows, out of the front.

  cacheFile() {
    return join(
      this.cacheDirectory,
      `${cacheKey(this.backendSpec, this.sessionShape)}.json`,
    );
  }

  loadCache() {
    try {
      const stored = JSON.parse(readFileSync(this.cacheFile(), "utf8"));
      if (stored?.version === CACHE_FORMAT && typeof stored.lists === "object")
        return { initialize: stored.initialize, lists: stored.lists };
    } catch {
      // A missing or unreadable cache only costs one backend start.
    }
    return { initialize: undefined, lists: {} };
  }

  saveCache() {
    const file = this.cacheFile();
    const staging = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(
        staging,
        JSON.stringify({
          version: CACHE_FORMAT,
          initialize: this.cache.initialize,
          lists: this.cache.lists,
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

/**
 * The cache is valid for one backend build and configuration and one client
 * handshake shape. Package versions of file arguments catch upgrades whose
 * launcher bytes did not change.
 */
const cacheKey = (backendSpec, sessionShape) => {
  const configuration = Object.entries(backendSpec.env)
    .filter(([name]) => /^(REA|MCP)_/.test(name) && name !== IDLE_RELEASE_ENV)
    .sort(([left], [right]) => left.localeCompare(right));
  const identity = {
    command: backendSpec.command,
    args: backendSpec.args,
    packages: backendSpec.args.map(packageIdentityOf),
    configuration,
    protocolVersion: sessionShape?.protocolVersion,
    capabilities: sessionShape?.capabilities,
  };
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex")
    .slice(0, 32);
};

/** Name and version of the nearest package.json above a file argument. */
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

/** Split a stream into newline-delimited frames, as MCP stdio defines them. */
const readFrames = (stream, onLine, onEnd = () => undefined) => {
  let buffered = "";
  let ended = false;
  const end = (failure) => {
    if (ended) return;
    ended = true;
    onEnd(failure);
  };
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk) => {
    if (ended) return;
    buffered += chunk;
    if (buffered.length > MAX_FRAME_LENGTH) {
      end(`rea: MCP frame is longer than ${MAX_FRAME_LENGTH} characters`);
      return;
    }
    let newline = buffered.indexOf("\n");
    while (newline !== -1) {
      const line = buffered.slice(0, newline).replace(/\r$/, "");
      buffered = buffered.slice(newline + 1);
      if (line.trim() !== "") onLine(line);
      newline = buffered.indexOf("\n");
    }
  });
  // A closed or failed stream ends the session like EOF does.
  stream.on("end", () => end(undefined));
  stream.on("close", () => end(undefined));
  stream.on("error", () => end(undefined));
};

const parseFrame = (line) => {
  try {
    const value = JSON.parse(line);
    return typeof value === "object" && value !== null ? value : undefined;
  } catch {
    return undefined;
  }
};

const hasId = (message) =>
  typeof message.id === "string" || typeof message.id === "number";
const isRequest = (message) =>
  hasId(message) && typeof message.method === "string";
const isResponse = (message) => hasId(message) && message.method === undefined;
const idKey = (id) => JSON.stringify(id);
const requestIdsOf = (message) =>
  Array.isArray(message)
    ? message.filter((m) => m && isRequest(m)).map((m) => m.id)
    : [];

/** Cache key of a listing request, or undefined when it is not cacheable. */
const listEntryKey = (message) => {
  if (!CACHED_KIND_BY_METHOD.has(message.method)) return undefined;
  const { _meta, ...params } = message.params ?? {};
  void _meta; // progress tokens differ per request and do not change the page
  return `${message.method} ${JSON.stringify(params)}`;
};

const text = (value) =>
  value instanceof Error ? value.message : String(value);
