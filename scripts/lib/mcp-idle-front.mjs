import { constants as bufferConstants } from "node:buffer";
import { spawn as spawnProcess } from "node:child_process";
import { IdleCatalog } from "./mcp-idle-catalog.mjs";
import {
  StdioReplies,
  CACHED_KIND_BY_METHOD,
  LIST_CHANGED_PATTERN,
  META_PROTOCOL_VERSION,
  META_CLIENT_CAPABILITIES,
  readFrames,
  parseFrame,
  isRequest,
  isResponse,
  idKey,
  requestIdsOf,
  listEntryKey,
  text,
} from "./mcp-idle-protocol.mjs";

const FRONT_REQUEST_PREFIX = "rea-idle-front:";
const BACKEND_STOP_GRACE_MS = 35_000;
const BACKEND_HANDSHAKE_TIMEOUT_MS = 120_000;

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
    this.replies = new StdioReplies(this.output);
    this.writeStderr =
      options.writeStderr ?? ((text) => process.stderr.write(text));
    this.spawn = options.spawn ?? spawnProcess;

    this.backend = undefined;
    this.cache = undefined;
    this.clientInitializeParams = undefined;
    this.protocolVersion = undefined;
    this.loggingLevelParams = undefined;
    this.pendingClientRequests = new Map();
    this.pendingBackendRequests = new Set();
    this.queuedForwards = 0;
    this.forwardChain = Promise.resolve();
    this.servedFromCache = new Map();
    this.idleTimer = undefined;
    this.clientClosed = false;
  }

  async run() {
    let exitCode = 0;
    const exit = new Promise((resolve) => {
      const disconnect = (failure) => {
        if (this.clientClosed) return;
        this.clientClosed = true;
        this.pendingClientRequests.clear();
        if (this.backend)
          this.failBackendRequests(this.backend, "client disconnected");
        if (failure !== undefined) {
          exitCode = 1;
          this.writeStderr(text(failure) + "\n");
        }
        resolve();
      };
      this.output.on("error", disconnect);
      this.output.once("close", () => disconnect());
      readFrames(
        this.input,
        (line) => this.onClientLine(line),
        (failure, eof) => {
          if (eof) void this.forwardChain.then(resolve, disconnect);
          else disconnect(failure);
        },
      );
    });
    await exit;
    this.input.destroy?.();
    const stopped = this.stopBackend();
    await this.forwardChain;
    const closed = await stopped;
    if (!closed && this.backend)
      this.failBackendRequests(this.backend, "cleanup timed out");
    this.clientClosed = true;
    return closed ? exitCode : 1;
  }

  onClientLine(line) {
    if (this.clientClosed) return;
    const message = parseFrame(line);
    if (message === undefined || Array.isArray(message)) {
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
    } else if (message.method === "notifications/cancelled") {
      const key = idKey(message.params?.requestId);
      const pending = this.pendingClientRequests.get(key);
      if (!this.pendingClientRequests.delete(key)) return;
      if (pending.backend?.state === "live")
        this.writeToBackend(pending.backend, line);
      this.scheduleIdleRelease();
    } else if (message.method === "notifications/initialized") {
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
      this.adoptSessionShape("discover", {
        protocolVersion: meta[META_PROTOCOL_VERSION],
        capabilities: meta[META_CLIENT_CAPABILITIES],
      });
    }
    if (method === "ping" && !this.backendIsLive()) {
      this.replies.replyCompletion(message, this.protocolVersion);
      return;
    }
    if (method === "logging/setLevel") {
      this.loggingLevelParams = message.params;
      if (!this.backendIsLive() && this.queuedForwards === 0) {
        this.replies.replyCompletion(message, this.protocolVersion);
        return;
      }
    }
    const entryKey = listEntryKey(message);
    if (entryKey !== undefined) {
      const kind = CACHED_KIND_BY_METHOD.get(method);
      const cached = this.cache?.lists[entryKey];
      if (cached !== undefined && !this.backendListChanged(kind)) {
        this.servedFromCache.set(entryKey, message);
        this.replies.replyResultText(message.id, cached);
        return;
      }
    }
    this.forward(line, [message.id], entryKey);
  }

  onClientInitialize(message) {
    const params = message.params ?? {};
    this.clientInitializeParams = params;
    this.adoptSessionShape("initialize", {
      protocolVersion: params.protocolVersion,
      capabilities: params.capabilities,
    });
    if (this.cache.initialize !== undefined) {
      this.protocolVersion = JSON.parse(this.cache.initialize).protocolVersion;
      this.replies.replyResultText(message.id, this.cache.initialize);
      return;
    }
    this.enqueue(async () => {
      try {
        const backend = await this.ensureBackend();
        if (backend && !this.clientClosed)
          this.replies.replyResult(message.id, backend.initializeResult);
      } catch (failure) {
        if (this.clientClosed) return;
        this.replies.replyError(
          message.id,
          `REA backend failed to start: ${text(failure)}`,
        );
      }
    });
  }

  adoptSessionShape(handshake, shape) {
    if (this.cache?.handshake === "initialize") return;
    this.servedFromCache.clear();
    this.protocolVersion = shape.protocolVersion;
    this.cache = new IdleCatalog(
      this.cacheDirectory,
      this.backendSpec,
      { handshake, ...shape },
      this.writeStderr,
    );
  }

  forward(line, requestIds, entryKey) {
    const requests = requestIds.map((id) => {
      const pending = {
        id,
        key: idKey(id),
        entryKey,
        backend: undefined,
        cache: this.cache,
      };
      this.pendingClientRequests.set(pending.key, pending);
      return pending;
    });
    const current = (request) =>
      this.pendingClientRequests.get(request.key) === request;
    const cancelled = () => requests.length > 0 && !requests.some(current);
    this.enqueue(async () => {
      try {
        const backend = await this.ensureBackend(cancelled);
        if (backend === undefined || this.clientClosed || cancelled()) return;
        if (backend.state !== "live")
          throw new Error("it stopped before the request was sent");
        for (const request of requests) request.backend = backend;
        this.writeToBackend(backend, line);
      } catch (failure) {
        for (const request of requests) {
          if (!current(request)) continue;
          this.pendingClientRequests.delete(request.key);
          this.replies.replyError(
            request.id,
            `REA backend is unavailable: ${text(failure)}`,
          );
        }
      }
    });
  }

  enqueue(task) {
    this.queuedForwards += 1;
    this.cancelIdleRelease();
    this.forwardChain = this.forwardChain.then(task).finally(() => {
      this.queuedForwards -= 1;
      this.scheduleIdleRelease();
    });
  }

  async ensureBackend(cancelled) {
    if (this.backend?.state === "stopping" && !(await this.backend.stopAttempt))
      throw new Error(
        "The previous MCP backend is still cleaning up. Retry after it exits.",
      );
    if (this.clientClosed || cancelled?.()) return;
    const backend = (this.backend ??= this.startBackend());
    if (
      this.clientInitializeParams !== undefined &&
      backend.initializeResult === undefined
    ) {
      try {
        await this.initializeBackend(backend);
      } catch (failure) {
        void this.stopBackend();
        throw failure;
      }
    }
    if (this.clientClosed) return;
    if (backend.state === "starting") {
      backend.state = "live";
      void this.recheckServedLists(backend);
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
      exited: undefined,
    };
    backend.exited = new Promise((done) => {
      let failure;
      child.on("error", (cause) => {
        failure = cause;
        this.writeStderr(`rea: MCP backend process error: ${text(cause)}\n`);
      });
      child.once("close", (code, signal) => {
        this.onBackendExit(
          backend,
          failure ??
            (signal === null ? `exit code ${code}` : `signal ${signal}`),
        );
        done(true);
      });
    });
    child.stdin.on("error", () => undefined);
    readFrames(
      child.stdout,
      (line) => this.onBackendLine(backend, line),
      (failure) => {
        if (failure === undefined || backend.state === "exited") return;
        this.writeStderr(`rea: MCP backend output failed: ${text(failure)}\n`);
        this.failBackendRequests(backend, failure);
        void this.stopBackend();
      },
      bufferConstants.MAX_STRING_LENGTH,
    );
    return backend;
  }

  async initializeBackend(backend) {
    const initializeResult = await this.frontRequest(
      backend,
      "initialize",
      this.clientInitializeParams,
    );
    if (this.clientClosed) return;
    this.protocolVersion = initializeResult?.protocolVersion;
    this.writeToBackend(backend, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    if (this.loggingLevelParams !== undefined)
      await this.frontRequest(
        backend,
        "logging/setLevel",
        this.loggingLevelParams,
      ).catch((failure) =>
        this.writeStderr(
          `rea: backend refused logging/setLevel: ${text(failure)}\n`,
        ),
      );
    if (this.clientClosed) return;
    backend.initializeResult = initializeResult;
    if (this.cache !== undefined) {
      this.cache.initialize = JSON.stringify(initializeResult);
      this.cache.save();
    }
  }

  async frontRequest(backend, method, params) {
    const id = `${FRONT_REQUEST_PREFIX}${backend.nextFrontRequest++}`;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(
      () => reject(new Error(`${method} timed out`)),
      BACKEND_HANDSHAKE_TIMEOUT_MS,
    );
    backend.frontRequests.set(id, { resolve, reject });
    try {
      this.writeToBackend(backend, { jsonrpc: "2.0", id, method, params });
      return await promise;
    } finally {
      clearTimeout(timer);
      backend.frontRequests.delete(id);
      this.scheduleIdleRelease();
    }
  }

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
        return;
      }
      if (this.clientClosed) return;
      const freshText = JSON.stringify(fresh);
      if (freshText === this.cache.lists[entryKey]) continue;
      this.cache.lists[entryKey] = freshText;
      if (kind !== null) changedKinds.add(kind);
    }
    this.servedFromCache.clear();
    if (changedKinds.size === 0) return;
    this.cache.save();
    for (const kind of changedKinds) this.replies.notifyListChanged(kind);
  }

  onBackendLine(backend, line) {
    if (this.clientClosed) return;
    const message = parseFrame(line);
    if (message !== undefined && !Array.isArray(message)) {
      if (isResponse(message)) {
        const frontRequest = backend.frontRequests.get(message.id);
        if (frontRequest !== undefined) {
          if (message.error === undefined) frontRequest.resolve(message.result);
          else frontRequest.reject(new Error(text(message.error.message)));
          return;
        }
        this.recordClientResponse(backend, message);
      } else if (isRequest(message)) {
        this.pendingBackendRequests.add(idKey(message.id));
      } else if (message.method === "notifications/cancelled") {
        this.pendingBackendRequests.delete(idKey(message.params?.requestId));
      } else {
        const changed = LIST_CHANGED_PATTERN.exec(message.method ?? "");
        if (changed !== null) backend.listChanged.add(changed[1]);
      }
    }
    this.replies.writeToClient(line);
    this.scheduleIdleRelease();
  }

  recordClientResponse(backend, message) {
    const key = idKey(message.id);
    const pending = this.pendingClientRequests.get(key);
    if (pending === undefined) return;
    this.pendingClientRequests.delete(key);
    const { entryKey } = pending;
    if (entryKey === undefined || message.result === undefined) return;
    if (this.cache === undefined || this.cache !== pending.cache) return;
    const kind = CACHED_KIND_BY_METHOD.get(entryKey.split(" ", 1)[0]);

    if (backend.listChanged.has(kind)) return;
    this.cache.lists[entryKey] = JSON.stringify(message.result);
    this.cache.save();
  }

  failBackendRequests(backend, reason) {
    for (const request of backend.frontRequests.values())
      request.reject(new Error(`REA backend stopped (${text(reason)})`));
    backend.frontRequests.clear();
    for (const [key, pending] of this.pendingClientRequests) {
      if (pending.backend !== backend) continue;
      this.pendingClientRequests.delete(key);
      this.replies.replyError(
        pending.id,
        `REA backend stopped (${text(reason)})`,
      );
    }
    this.pendingBackendRequests.clear();
  }

  onBackendExit(backend, reason) {
    const expected = backend.state === "stopping";
    backend.state = "exited";
    if (this.backend === backend) this.backend = undefined;
    this.cancelIdleRelease();
    this.failBackendRequests(backend, reason);
    if (!expected && !this.clientClosed)
      this.writeStderr(
        `rea: MCP backend stopped unexpectedly (${text(reason)})\n`,
      );

    if (!this.clientClosed)
      for (const kind of backend.listChanged)
        this.replies.notifyListChanged(kind);
  }

  backendIsLive() {
    return this.backend !== undefined && this.backend.state !== "stopping";
  }

  backendListChanged(kind) {
    return this.backendIsLive() && this.backend.listChanged.has(kind);
  }

  isBusy() {
    return (
      this.queuedForwards > 0 ||
      this.backend.frontRequests.size > 0 ||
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

  async releaseIdleBackend() {
    this.idleTimer = undefined;
    if (this.backend?.state !== "live" || this.isBusy()) return;
    if (await this.stopBackend())
      this.writeStderr(
        `rea: released idle MCP backend after ${this.idleReleaseMs} ms. The next request starts a new one.\n`,
      );
  }

  stopBackend() {
    const backend = this.backend;
    if (backend === undefined) return true;
    if (backend.state === "stopping") return backend.stopAttempt;
    backend.state = "stopping";
    this.cancelIdleRelease();
    backend.stopAttempt = this.waitForStop(backend);
    backend.child.stdin.end();
    return backend.stopAttempt;
  }

  async waitForStop(backend) {
    let timer;
    const deadline = new Promise((done) => {
      timer = setTimeout(() => done(false), BACKEND_STOP_GRACE_MS);
    });
    const closed = await Promise.race([backend.exited, deadline]);
    clearTimeout(timer);
    if (!closed) {
      this.writeStderr(
        "rea: MCP backend cleanup did not finish. Waiting for the previous process to exit.\n",
      );
      this.killBackend(backend);
    }
    return closed;
  }

  killBackend(backend) {
    if (backend.state === "exited") return;
    try {
      if (!backend.child.kill())
        this.writeStderr("rea: MCP backend did not accept the stop request.\n");
    } catch (cause) {
      this.writeStderr(`rea: failed to stop MCP backend: ${text(cause)}\n`);
    }
  }

  writeToBackend(backend, message) {
    if (backend.state === "exited") return;
    const line =
      typeof message === "string" ? message : JSON.stringify(message);
    backend.child.stdin.write(`${line}\n`);
  }
}
