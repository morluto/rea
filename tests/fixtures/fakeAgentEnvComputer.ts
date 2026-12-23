import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  observeProcessStartIdentity,
  signalProcessWithStartIdentity,
} from "../../src/process/ProcessOwnershipObservation.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  readFile,
  readdir,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";

import { onTestFinished } from "vitest";

import { readHostFile } from "../../src/desktop/HostFileRead.js";
import { DesktopBuildComputers } from "../../src/application/desktop/DesktopBuildComputers.js";
import type { BuildComputerDefaults } from "../../src/desktop/BuildComputerEnvironment.js";
import { awaitAcknowledgement } from "./lifecycleAcknowledgement.js";
import { createTestTempDirectory } from "./temporaryDirectory.js";
import { waitFor } from "../support/testWait.js";

export const FAKE_FRAME_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR42mNgYGD4//8/AAYBAv67yYXpAAAAAElFTkSuQmCC";
const FAKE_BLANK_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAC0lEQVR42mNgAAMAAAcAASEi2xMAAAAASUVORK5CYII=";
export const FAKE_SEGMENTS = [
  Buffer.from("not really an mp4 segment"),
  Buffer.from("nor is this second one"),
];
const segmentPath = (index: number) =>
  `rec-000000000001/${String(index).padStart(4, "0")}.mp4`;

export interface FakeComputerOptions {
  readonly notReadyPolls?: number;
  readonly readinessFails?: boolean;
  readonly frameCharacters?: number;
  readonly blankFrames?: number;
  readonly screenshotDelaysMs?: readonly number[];
  readonly jpegScreenshotData?: readonly string[];
  readonly segmentPadding?: number;
  readonly lostRecordingStarts?: number;
  readonly exec?: {
    readonly home: string;
    readonly bin: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly dropReplies?: string[];
  };
  readonly app?: FakeApp;
}

const COMPUTER_TOOLS = [
  "computer_screenshot",
  "computer_click",
  "computer_drag",
  "computer_scroll",
  "computer_type",
  "computer_key",
  "computer_wait",
] as const;

export interface FakeApp {
  readonly name: string;
  state: Record<string, unknown>;
  readonly seed: Record<string, unknown>;
  readonly methods: string[];
  failGets?: number;
  onGet?: () => void | Promise<void>;
  readonly unreadyAfterReset?: number;
  unready?: number;
}

export interface FakeComputer {
  readonly url: string;
  readonly token: string;
  readonly calls: { name: string; arguments: Record<string, unknown> }[];
  readonly unauthorized: string[];
  readonly recordingRequests: { path: string; body: unknown }[];
  readonly dataRequests: unknown[];
  refuseNext(name: string, message: string): void;
  loseNext(name: string): void;
  close(): Promise<void>;
}

const readBody = async (request: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

const sendJson = (response: ServerResponse, status: number, value: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
};

const startFakeDriver = async (
  calls: FakeComputer["calls"],
  refusals: Map<string, string>,
  options: FakeComputerOptions,
) => {
  const frameData =
    options.frameCharacters === undefined
      ? FAKE_FRAME_PNG
      : "A".repeat(options.frameCharacters);
  let blankFrames = options.blankFrames ?? 0;
  let screenshots = 0;
  let jpegScreenshots = 0;
  const mcp = new McpServer({ name: "fake-reference-driver", version: "1" });
  for (const name of COMPUTER_TOOLS)
    mcp.registerTool(
      name,
      { description: name, inputSchema: z.looseObject({}) },
      async (args: Record<string, unknown>, context: ServerContext) => {
        calls.push({ name, arguments: args });
        if (name === "computer_screenshot") {
          screenshots += 1;
          const wait = options.screenshotDelaysMs?.[screenshots - 1] ?? 0;
          if (wait > 0)
            await delay(wait, undefined, {
              signal: context.mcpReq.signal,
              ref: false,
            }).catch(() => undefined);
        }
        const refusal = refusals.get(name);
        if (refusal !== undefined) {
          refusals.delete(name);
          return { content: [{ type: "text", text: refusal }], isError: true };
        }
        const frame = { frame_id: `f${String(calls.length)}`, width: 1280 };
        const blank = name === "computer_screenshot" && blankFrames > 0;
        if (blank) blankFrames -= 1;
        const jpegData =
          name === "computer_screenshot" && args.format === "jpeg"
            ? options.jpegScreenshotData?.[jpegScreenshots++]
            : undefined;
        const image =
          name === "computer_screenshot" || args.screenshot === true
            ? [
                {
                  type: "image" as const,
                  data: blank ? FAKE_BLANK_PNG : (jpegData ?? frameData),
                  mimeType: "image/png",
                },
              ]
            : [];
        return {
          content: [{ type: "text" as const, text: `${name} done` }, ...image],
          structuredContent:
            name === "computer_screenshot"
              ? frame
              : { applied: "yes", ...(image.length === 0 ? {} : { frame }) },
        };
      },
    );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => "fake-session",
    enableJsonResponse: true,
  });
  await mcp.connect(transport);
  return { mcp, transport };
};

const homeFileParts = async (home: string, paths: readonly string[]) => {
  const parts: unknown[] = [];
  const visit = async (path: string): Promise<void> => {
    const entry = await stat(path).catch(() => undefined);
    if (entry?.isDirectory() === true)
      for (const name of (await readdir(path)).sort())
        await visit(join(path, name));
    else if (entry?.isFile() === true)
      parts.push({
        kind: "file",
        file: { bytes: (await readFile(path)).toString("base64") },
        metadata: {
          "urn:agentenv:data-objects/v1": { path: relative(home, path) },
        },
      });
  };
  for (const path of paths) await visit(join(home, path));
  return parts;
};

const EXEC_STDOUT_BYTES = 1024 * 1024;

interface ExecSessions {
  readonly running: Set<ChildProcess>;
  readonly owned: Map<number, string>;
}

const rememberOwned = async (
  sessions: ExecSessions,
  pid: number | undefined,
) => {
  if (pid === undefined || sessions.owned.has(pid)) return;
  const observed = await observeProcessStartIdentity(pid);
  if (observed?.state === "readable")
    sessions.owned.set(pid, observed.identity);
};

const noteChildren = async (
  sessions: ExecSessions,
  pid: number | undefined,
) => {
  if (pid === undefined) return;
  try {
    const text = readFileSync(
      `/proc/${String(pid)}/task/${String(pid)}/children`,
      "utf8",
    );
    for (const id of text.trim().split(/\s+/u)) {
      const child = Number(id);
      if (Number.isSafeInteger(child) && child > 0)
        await rememberOwned(sessions, child);
    }
  } catch {
    // The process has exited, or this host does not expose /proc.
  }
};

const stopExecSessions = async (sessions: ExecSessions) => {
  for (const child of sessions.running) await noteChildren(sessions, child.pid);
  for (const child of sessions.running) child.kill("SIGTERM");
  for (const [pid, identity] of sessions.owned)
    await signalProcessWithStartIdentity(pid, identity, "SIGTERM", {
      sendSignal: (target, signal) => {
        try {
          process.kill(-target, signal);
        } catch {
          process.kill(target, signal);
        }
      },
    });
};

const runExec = (
  exec: NonNullable<FakeComputerOptions["exec"]>,
  token: string,
  argv: readonly string[],
  sessions: ExecSessions,
) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const [command = "", ...rest] = argv;
    const child = spawn(command, rest, {
      cwd: exec.home,
      env: {
        ...process.env,
        ...exec.env,
        HOME: exec.home,
        PATH: `${exec.bin}:${process.env.PATH ?? ""}`,
        AGENTENV_CONTROL_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    sessions.running.add(child);
    const stdout: Buffer[] = [];
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
    child.once("error", reject);
    child.once("close", (code) => {
      void (async () => {
        await noteChildren(sessions, child.pid);
        const output = Buffer.concat(stdout);
        for (const match of output
          .toString("utf8")
          .matchAll(/"pid":\s*(\d+)/gu)) {
          const capture = Number(match[1]);
          if (Number.isSafeInteger(capture) && capture > 0)
            await rememberOwned(sessions, capture);
        }
        sessions.running.delete(child);
        resolve({
          exit_code: code,
          stdout: output.subarray(0, EXEC_STDOUT_BYTES).toString("utf8"),
          stderr,
          truncated: output.length > EXEC_STDOUT_BYTES,
          timed_out: false,
        });
      })().catch(reject);
    });
  });

const LOST = Symbol("lost reply");
const toolCall = z.object({
  method: z.literal("tools/call"),
  params: z.object({ name: z.string() }),
});

const appRoute = async (
  app: FakeApp,
  request: { id?: number; method?: string },
) => {
  const method = request.method ?? "";
  app.methods.push(method);
  if (method === "data/get") await app.onGet?.();
  if (method === "data/get" && (app.failGets ?? 0) > 0) {
    app.failGets = (app.failGets ?? 0) - 1;
    return {
      jsonrpc: "2.0",
      id: request.id,
      error: { code: -32000, message: "the app is busy", data: {} },
    };
  }
  if (method === "data/reset") {
    app.state = structuredClone(app.seed);
    app.unready = app.unreadyAfterReset ?? 0;
  }
  return {
    jsonrpc: "2.0",
    id: request.id,
    result:
      method === "data/get"
        ? {
            parts: [
              ...Object.entries(app.state).map(([path, view]) => ({
                kind: "file",
                file: {
                  bytes: Buffer.from(JSON.stringify(view)).toString("base64"),
                  name: path.split("/").at(-1),
                },
                metadata: { "urn:agentenv:data-objects/v1": { path } },
              })),
              { kind: "data", data: { state: app.state } },
            ],
          }
        : {},
  };
};

const relaunching = (app: FakeApp | undefined) => {
  if (app === undefined || (app.unready ?? 0) === 0) return undefined;
  app.unready = (app.unready ?? 0) - 1;
  return { ready: false, checks: [{ name: app.name, ok: false }] };
};

const execRoute = async (
  exec: NonNullable<FakeComputerOptions["exec"]>,
  token: string,
  argv: readonly string[],
  sessions: ExecSessions,
) => {
  const answer = await runExec(exec, token, argv, sessions);
  const { dropReplies } = exec;
  const requested = dropReplies?.[0];
  const [command, operation] = requested?.split(":") ?? [];
  if (
    command !== argv[4] ||
    (operation !== undefined && !argv[5]?.includes(`"${operation}"`))
  )
    return answer;
  if (dropReplies === undefined) return answer;
  dropReplies.shift();
  return LOST;
};

const buildRoute = async (
  options: FakeComputerOptions,
  token: string,
  path: string,
  parsed: unknown,
  sessions: ExecSessions,
): Promise<unknown> => {
  const { app, exec } = options;
  const request = parsed as {
    id?: number;
    method?: string;
    argv?: string[];
    params?: {
      paths?: string[];
      parts?: {
        file: { bytes: string };
        metadata: Record<string, { path: string }>;
      }[];
    };
  };
  if (path === "/.well-known/agent-env.json")
    return {
      name: "fake-computer",
      children_environments:
        app === undefined
          ? []
          : [{ name: app.name, url: `/svc/${app.name}/agentenv` }],
    };
  if (app !== undefined && path === `/svc/${app.name}/agentenv`)
    return appRoute(app, request);
  if (path === "/agentenv/ext/computer-ready/status") return relaunching(app);
  if (exec === undefined) return undefined;
  if (path === "/agentenv/ext/computer-exec/run")
    return execRoute(exec, token, request.argv ?? [], sessions);
  if (path === "/agentenv" && request.method === "data/add") {
    for (const part of request.params?.parts ?? []) {
      const [marker] = Object.values(part.metadata);
      if (marker === undefined) continue;
      await mkdir(dirname(join(exec.home, marker.path)), { recursive: true });
      await writeFile(
        join(exec.home, marker.path),
        Buffer.from(part.file.bytes, "base64"),
      );
    }
    return { jsonrpc: "2.0", id: request.id, result: {} };
  }
  const paths = request.params?.paths ?? [];
  if (
    path !== "/agentenv" ||
    (paths[0] ?? ".agentenv-recordings/").startsWith(".agentenv-recordings/")
  )
    return undefined;
  return {
    jsonrpc: "2.0",
    id: request.id,
    result: { parts: await homeFileParts(exec.home, paths) },
  };
};

interface FakeState {
  readonly options: FakeComputerOptions;
  readonly recordingRequests: FakeComputer["recordingRequests"];
  readonly dataRequests: unknown[];
  polls: number;
  lostStarts: number;
}

const segments = FAKE_SEGMENTS.map((bytes, index) => ({
  index,
  path: segmentPath(index),
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
}));

const frameworkRoute = (
  state: FakeState,
  path: string,
  parsed: unknown,
): unknown => {
  if (path === "/agentenv/ext/computer-ready/status") {
    state.polls += 1;
    const ready =
      state.options.readinessFails !== true &&
      state.polls > (state.options.notReadyPolls ?? 0);
    return {
      ready,
      checks: [
        {
          name: "display",
          ok: ready,
          detail: state.options.readinessFails === true ? "Xvfb exited" : "",
          ...(state.options.readinessFails === true ? { final: true } : {}),
        },
      ],
    };
  }
  if (path.startsWith("/agentenv/ext/computer-recording/")) {
    state.recordingRequests.push({ path, body: parsed });
    if (path.endsWith("/start") && state.lostStarts > 0) {
      state.lostStarts -= 1;
      return LOST;
    }
    return path.endsWith("/start")
      ? {
          recording_id: "rec-000000000001",
          started_at: "2026-11-05T00:00:00Z",
          format: "video/mp4; codecs=avc1",
        }
      : {
          recording_id: "rec-000000000001",
          fps: 10,
          started_at: "2026-11-05T00:00:00Z",
          ended_at: "2026-11-05T00:00:15Z",
          ended_by: "request",
          segments,
        };
  }
  const { id, params } = parsed as { id: number; params: { paths: string[] } };
  state.dataRequests.push(params.paths);
  const padding = Buffer.alloc(state.options.segmentPadding ?? 0, 0x20);
  return {
    jsonrpc: "2.0",
    id,
    result: {
      parts: FAKE_SEGMENTS.flatMap((bytes, index) => {
        const home = `.agentenv-recordings/${segmentPath(index)}`;
        return params.paths.some(
          (requested) => home === requested || home.startsWith(`${requested}/`),
        )
          ? [
              {
                kind: "file",
                file: {
                  bytes: Buffer.concat([bytes, padding]).toString("base64"),
                  name: home.split("/").at(-1),
                },
                metadata: { "urn:agentenv:data-objects/v1": { path: home } },
              },
            ]
          : [];
      }),
    },
  };
};

export const startFakeComputer = async (
  options: FakeComputerOptions = {},
): Promise<FakeComputer> => {
  const token = "fake-control-token-0123456789abcdef";
  const calls: FakeComputer["calls"] = [];
  const unauthorized: string[] = [];
  const state: FakeState = {
    options,
    recordingRequests: [],
    dataRequests: [],
    polls: 0,
    lostStarts: options.lostRecordingStarts ?? 0,
  };
  const sessions: ExecSessions = { running: new Set(), owned: new Map() };
  const refusals = new Map<string, string>();
  const lostReplies = new Set<string>();
  const { mcp, transport } = await startFakeDriver(calls, refusals, options);
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const body = await readBody(request);
      if (url.pathname === "/mcp" && request.method === "GET") {
        sendJson(response, 405, {});
        return;
      }
      if (url.pathname === "/mcp") {
        const headers = new Headers();
        for (const [key, value] of Object.entries(request.headers))
          if (typeof value === "string") headers.set(key, value);
        const answer = await transport.handleRequest(
          new Request(url, {
            method: request.method ?? "GET",
            headers,
            ...(body.length === 0 ? {} : { body }),
          }),
        );
        const called = toolCall.safeParse(
          body.length === 0 ? null : JSON.parse(String(body)),
        );
        if (called.success && lostReplies.delete(called.data.params.name)) {
          response.destroy();
          return;
        }
        response.writeHead(answer.status, Object.fromEntries(answer.headers));
        response.end(Buffer.from(await answer.arrayBuffer()));
        return;
      }
      if (request.headers.authorization !== `Bearer ${token}`) {
        unauthorized.push(url.pathname);
        sendJson(response, 401, { ok: false });
        return;
      }
      const parsed: unknown = body.length === 0 ? {} : JSON.parse(String(body));
      const answer =
        (await buildRoute(options, token, url.pathname, parsed, sessions)) ??
        frameworkRoute(state, url.pathname, parsed);
      if (answer === LOST) response.destroy();
      else sendJson(response, 200, answer);
    })().catch((cause: unknown) => {
      response.destroy(cause instanceof Error ? cause : undefined);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    token,
    calls,
    unauthorized,
    recordingRequests: state.recordingRequests,
    dataRequests: state.dataRequests,
    refuseNext: (name, message) => refusals.set(name, message),
    loseNext: (name) => lostReplies.add(name),
    close: async () => {
      await stopExecSessions(sessions);
      await mcp.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

const FAKE_BUNDLE_MODULE = String.raw`
import glob
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import types

STATE = os.environ["FAKE_STATE"]
DECLARE = """
import importlib.util, sys
folder, file = sys.argv[1], sys.argv[2]
sys.path.insert(0, folder)
spec = importlib.util.spec_from_file_location("computer_driver_module", folder + "/" + file)
spec.loader.get_code(spec.name)
"""


def _note(name, value):
    with open(os.path.join(STATE, name), "a") as handle:
        handle.write(json.dumps(value) + "\n")


def _interrupted(*_):
    _note("interrupted.jsonl", {"pid": os.getpid()})
    raise KeyboardInterrupt("cancelled")


class _Result:
    def __init__(self, run):
        self.runs = (run,)

    def teardown(self):
        _note("teardowns.jsonl", {"pid": os.getpid()})
        still_up = ("sbx-fake",) if os.environ.get("FAKE_TEARDOWN_FAILS") else ()
        report = types.SimpleNamespace(still_up=still_up)
        return types.SimpleNamespace(runs=(types.SimpleNamespace(torn_down=report),))


def run_bundle(root, *, tasks=(), keep=False, emulate=True, sandbox=None, on_progress=None):
    previous = signal.signal(signal.SIGTERM, _interrupted)
    _note("runs.jsonl", {"root": str(root), "tasks": list(tasks), "keep": keep, "emulate": emulate,
                         "sandbox": sandbox})
    _note("settings.jsonl", {name: hashlib.sha256(value.encode()).hexdigest() for name, value in os.environ.items()
                             if name.startswith("REA_") and not name.startswith(("REA_AGENT_ENV", "REA_DOCKER",
                                                                                 "REA_BUILD_COMPUTER"))})
    for path in glob.glob(os.path.join(root, "envs", "*", "*.py")):
        subprocess.run([sys.executable, "-c", DECLARE, os.path.dirname(path), os.path.basename(path)], check=True)
    shutil.copytree(root, os.path.join(STATE, "bundle"), dirs_exist_ok=True)
    os.system("echo a build writing to stdout")
    print("agentenv writing to stdout")
    on_progress("deploying the computer")
    if os.environ.get("FAKE_HOLD_DEPLOY"):
        _note("deploying.jsonl", {"pid": os.getpid()})
        signal.pause()
    signal.signal(signal.SIGTERM, previous)
    chatter = int(os.environ.get("FAKE_CHATTER_BYTES", "0"))
    for line in range(chatter // 80):
        print(f"chatter {line:05d}: Get:1 http://ports.ubuntu.com/ubuntu-ports noble/main arm64 libfoo", file=sys.stderr)
    if os.environ.get("FAKE_FAIL"):
        print(f"E: {os.environ['FAKE_FAIL']}", file=sys.stderr, flush=True)
        raise RuntimeError(os.environ["FAKE_FAIL"])
    url = os.environ["FAKE_COMPUTER_URL"]
    named = os.path.join(root, "fake-computer-url")
    if os.path.exists(named):
        with open(named) as handle:
            url = handle.read().strip()
    env = types.SimpleNamespace(environment_url=url, mcp_url=url + "/mcp", sandbox_id="sbx-fake",
                                control_token=os.environ["FAKE_COMPUTER_TOKEN"])
    run = types.SimpleNamespace(context=types.SimpleNamespace(deployed_envs=[env]), error=None, failed_steps=[])
    return _Result(run)
`;

export interface FakeAgentEnvRunner {
  readonly state: string;
  readonly environment: Readonly<Record<string, string>>;
  notes(name: string): Promise<unknown[]>;
}

export const awaitFakeDeployWait = async (
  runner: FakeAgentEnvRunner,
  operation: Promise<unknown>,
): Promise<{ pid: number }[]> => {
  let observing = true;
  const acknowledgement = waitFor(async () => {
    if (!observing) return [];
    return z
      .tuple([z.object({ pid: z.int().positive() })])
      .parse(await runner.notes("deploying.jsonl"));
  });
  try {
    await awaitAcknowledgement(
      acknowledgement,
      operation,
      "fake deployment wait",
    );
    return await acknowledgement;
  } finally {
    observing = false;
    await Promise.allSettled([acknowledgement]);
  }
};

export const parseAgentEnvNotes = (text: string): unknown[] => {
  if (text.length === 0) return [];
  const terminated = text.endsWith("\n");
  const lines = text.split("\n");
  if (terminated) lines.pop();
  const records: unknown[] = [];
  for (const [index, line] of lines.entries()) {
    try {
      records.push(JSON.parse(line) as unknown);
    } catch (error) {
      if (!terminated && index === lines.length - 1) break;
      throw error;
    }
  }
  return records;
};

let cachedPython3Executable: string | undefined;

export const resolvePython3Executable = (): string => {
  cachedPython3Executable ??= execFileSync(
    "python3",
    ["-c", "import sys; print(sys.executable)"],
    { encoding: "utf8" },
  ).trim();
  return cachedPython3Executable;
};

export const fakeAgentEnvRunner = async (
  computer: Pick<FakeComputer, "url" | "token">,
): Promise<FakeAgentEnvRunner> => {
  const state = await createTestTempDirectory("fake-agentenv-");
  const python = resolvePython3Executable();
  await mkdir(join(state, "site", "agent_env"), { recursive: true });
  const runner = join(state, "agent-env");
  await writeFile(
    runner,
    `#!${python}\n# Stand-in runner: REA reads only its interpreter.\n`,
  );
  await chmod(runner, 0o755);
  await writeFile(join(state, "site", "agent_env", "__init__.py"), "");
  await writeFile(
    join(state, "site", "agent_env", "bundle.py"),
    FAKE_BUNDLE_MODULE,
  );
  return {
    state,
    environment: {
      REA_AGENT_ENV_COMMAND: runner,
      PYTHONPATH: join(state, "site"),
      FAKE_STATE: state,
      FAKE_COMPUTER_URL: computer.url,
      FAKE_COMPUTER_TOKEN: computer.token,
    },
    notes: async (name) => {
      const path = join(state, name);
      try {
        await access(path);
      } catch {
        return [];
      }
      return parseAgentEnvNotes(await readFile(path, "utf8"));
    },
  };
};

export const isolatedBuildDefaults =
  async (): Promise<BuildComputerDefaults> => {
    const empty = await createTestTempDirectory("build-defaults-");
    return { archiveDirectory: empty, searchPath: empty };
  };

export const fakeBuildComputers = async (
  options: FakeComputerOptions = {},
  environment: Readonly<Record<string, string>> = {},
) => {
  const computer = await startFakeComputer(options);
  onTestFinished(() => computer.close());
  const runner = await fakeAgentEnvRunner(computer);
  const computers = new DesktopBuildComputers(
    { ...process.env, ...runner.environment, ...environment },
    readHostFile,
    undefined,
    await isolatedBuildDefaults(),
  );
  const bundle = await createTestTempDirectory("exported-bundle-");
  await mkdir(join(bundle, "tasks"));
  await writeFile(join(bundle, "tasks", "smoke.json"), "[]\n");
  const start = () =>
    computers.start(
      { source: { kind: "bundle", path: bundle } },
      new AbortController().signal,
    );
  return { computer, runner, computers, start };
};
