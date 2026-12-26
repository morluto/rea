import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getHeapStatistics } from "node:v8";

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";

import {
  AnalysisResourceConstraintError,
  isAborted,
  type ResourceConstraintRecovery,
} from "../domain/analysisErrorCore.js";
import type { HostCapacityBudget } from "../domain/analysisRefusal.js";
import { Deadline } from "../domain/deadline.js";
import { ownedJsonObjectSchema, type JsonValue } from "../domain/jsonValue.js";
import { isCanonicalBase64 } from "../domain/stringPatterns.js";
import { StructuredContentMcpClient } from "../providers/StructuredContentMcpClient.js";
import {
  MCP_HTTP_MAX_MESSAGE_BYTES,
  validateMcpHttpResponse,
} from "../providers/Utf8McpResponse.js";
import type { ComputerHelper } from "./AgentEnvComputerHelper.js";
import type { ComputerRelease } from "../domain/desktop/computerRelease.js";
import type {
  ComputerCommandResult,
  ControlledComputer,
} from "../ports/BuildComputerControl.js";
import {
  DATA_OBJECTS,
  dataGetSchema,
  readHomeFiles,
  writeHomeFiles,
} from "./ComputerHomeFiles.js";
import { DRAWN_WAIT_MS, drawnScreenshot } from "./DrawnScreenshot.js";
import { awaitHttpReply, type HttpReply } from "./HttpReply.js";
import { redactExplicitText } from "../domain/explicitSensitiveValues.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

const READY_TIMEOUT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 120_000;

export interface ComputerStartTiming {
  readonly drawnWaitMs: number;
  readonly progressMs: number;
}

export const COMPUTER_START_TIMING: ComputerStartTiming = {
  drawnWaitMs: DRAWN_WAIT_MS,
  progressMs: 5_000,
};

const RECORDINGS = ".agentenv-recordings";
const CONTROL_RESPONSE_BYTES = 4 * 1024 * 1024;
const ENVELOPE_BYTES = 64 * 1024;
const EXEC_RESPONSE_BYTES = 16 * 1024 * 1024;
export const guestFileAnswerBytes = (bytes: number, files: number): number =>
  Math.ceil(bytes / 3) * 4 + ENVELOPE_BYTES * Math.max(files, 1);
const heapQuarter = () => Math.floor(getHeapStatistics().heap_size_limit / 4);
const GUEST_FILE_ANSWER_SOURCE = "v8.heap_size_limit/4";
const GUEST_FILE_ANSWER_COPIES = 3;

export const guestFileAnswerCeiling = (): number => heapQuarter();

export const guestFileAnswerWorkingBytes = (answerCeiling: number): number =>
  Math.floor(answerCeiling / GUEST_FILE_ANSWER_COPIES);

export const desktopFileReadBudget = (
  answerCeiling = guestFileAnswerCeiling(),
): HostCapacityBudget => ({
  effectiveBytes: guestFileAnswerWorkingBytes(answerCeiling),
  derivation: {
    source: GUEST_FILE_ANSWER_SOURCE,
    observedBytes: answerCeiling,
    simultaneousCopies: GUEST_FILE_ANSWER_COPIES,
  },
  recovery: "node-heap-startup",
});

const guestFileAnswerError = (
  fileBytes: number,
  files: number,
  answerCeiling: number,
  reason: string,
  limits: Readonly<Record<string, JsonValue>>,
  recovery: ResourceConstraintRecovery,
): AnalysisResourceConstraintError =>
  new AnalysisResourceConstraintError(
    "data/get",
    "memory",
    reason,
    {
      guest_file_bytes: fileBytes,
      file_count: files,
      answer_ceiling_bytes: answerCeiling,
      answer_working_bytes: guestFileAnswerWorkingBytes(answerCeiling),
      answer_copies: GUEST_FILE_ANSWER_COPIES,
      ceiling_source: GUEST_FILE_ANSWER_SOURCE,
      ...limits,
    },
    recovery,
  );

export const guestFileAnswerRefusal = (
  fileBytes: number,
  files: number,
  answerCeiling: number,
): AnalysisResourceConstraintError | undefined => {
  const answerBytes = guestFileAnswerBytes(fileBytes, files);
  const budget = desktopFileReadBudget(answerCeiling);
  const workingBytes = budget.effectiveBytes;
  if (answerBytes <= workingBytes) return undefined;
  const reason = `This data/get answer is limited to ${String(workingBytes)} wire bytes, one quarter of this process's V8 heap divided by ${String(GUEST_FILE_ANSWER_COPIES)} copies held while the answer is parsed (source ${GUEST_FILE_ANSWER_SOURCE}; the heap quarter is ${String(answerCeiling)} bytes). The computer reported ${String(fileBytes)} file bytes across ${String(files)} paths, which expand to ${String(answerBytes)} bytes once each file is base64 and its envelope is counted. The reported size does not raise the ceiling.`;
  return guestFileAnswerError(
    fileBytes,
    files,
    answerCeiling,
    reason,
    { answer_bytes: answerBytes },
    {
      hostCapacity: {
        ...budget,
        representation: "wire",
        requiredBytes: answerBytes,
      },
      retryable: false,
    },
  );
};

export interface GuestFilePart {
  readonly path: string | undefined;
  readonly bytes: Buffer;
}

/**
 * The decoded files, or a refusal when they contain more bytes than the
 * computer reported. An underreported size must not admit the larger body.
 */
const retainGuestFiles = (
  parts: readonly GuestFilePart[],
  reportedBytes: number,
  files: number,
  answerCeiling: number,
):
  | { readonly ok: true; readonly files: ReadonlyMap<string, Buffer> }
  | { readonly ok: false; readonly error: AnalysisResourceConstraintError } => {
  let decodedBytes = 0;
  const retained = new Map<string, Buffer>();
  for (const part of parts) {
    decodedBytes += part.bytes.length;
    if (part.path !== undefined) retained.set(part.path, part.bytes);
  }
  if (decodedBytes <= reportedBytes) return { ok: true, files: retained };
  const remediation = `The computer reported ${String(reportedBytes)} file bytes, but the data/get answer decoded to ${String(decodedBytes)} bytes. The extra bytes were not kept. Correct the guest's file-size report before trying again.`;
  return {
    ok: false,
    error: guestFileAnswerError(
      reportedBytes,
      files,
      answerCeiling,
      remediation,
      { decoded_file_bytes: decodedBytes },
      { remediationAction: remediation, retryable: false },
    ),
  };
};

const readinessSchema = z.object({
  ready: z.boolean(),
  checks: z
    .array(
      z.object({
        name: z.string(),
        ok: z.boolean(),
        detail: z.string().nullish(),
        final: z.boolean().optional(),
      }),
    )
    .default([]),
});
const recordingId = z.string().regex(/^rec-[0-9a-f]+$/u);
const recordingStartSchema = z.looseObject({
  recording_id: recordingId,
  started_at: z.string(),
});
const recordingManifestSchema = z.looseObject({
  recording_id: recordingId,
  segments: z.array(
    z.looseObject({
      index: z.int().nonnegative(),
      path: z.string(),
      bytes: z.int().nonnegative(),
      sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    }),
  ),
});
export type RecordingManifest = z.infer<typeof recordingManifestSchema>;
const rpcSchema = z.union([
  z.object({ result: z.looseObject({}) }),
  z.object({ error: z.looseObject({ message: z.string() }) }),
]);
const execSchema: z.ZodType<ComputerCommandResult> = z.object({
  exit_code: z.int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
  truncated: z.boolean(),
  timed_out: z.boolean(),
});
const cardSchema = z.looseObject({
  children_environments: z
    .array(z.looseObject({ name: z.string(), url: z.string().optional() }))
    .optional(),
});

interface RequestBounds {
  readonly limit?: { readonly bytes: number; readonly what: string };
  readonly timeoutMs?: number;
}

export interface DriverResult {
  readonly isError: boolean;
  readonly content: readonly Readonly<Record<string, JsonValue>>[];
  readonly structured: Readonly<Record<string, JsonValue>> | null;
}

export const readComputerScreenshotBytes = (
  reply: DriverResult,
): Buffer | undefined => {
  if (reply.isError) return undefined;
  const data = reply.content.find((block) => block.type === "image")?.data;
  if (typeof data !== "string" || data.length === 0 || !isCanonicalBase64(data))
    return undefined;
  return Buffer.from(data, "base64");
};

const readBounded = async (
  response: HttpReply,
  maxBytes: number,
  what: string,
): Promise<string> => {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (response.body !== null)
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes)
        throw new Error(`${what} is more than ${String(maxBytes)} bytes.`);
      chunks.push(chunk);
    }
  return Buffer.concat(chunks, bytes).toString("utf8");
};

export type ComputerStartReason = "handshake" | "not_ready" | "unusable";

export class ComputerStartFailure extends Error {
  readonly reason: ComputerStartReason;

  constructor(
    message: string,
    readonly remediation: string | undefined,
    options?: ErrorOptions & { readonly reason?: ComputerStartReason },
  ) {
    super(message, options);
    this.name = "ComputerStartFailure";
    this.reason = options?.reason ?? "unusable";
  }
}

export const computerFailedOnReadiness = (
  cause: unknown,
): cause is ComputerStartFailure =>
  cause instanceof ComputerStartFailure && cause.reason === "not_ready";

const helperWasNotReady = (error: string | undefined) =>
  error !== undefined && /\bnot ready\b|wasn't ready|didn't boot/u.test(error);

const progressHeartbeat = (
  helper: ComputerHelper,
  phase: { readonly name: string },
  progress: ((message: string) => void) | undefined,
  intervalMs: number,
) => {
  if (progress === undefined) return undefined;
  const startedAt = Date.now();
  return setInterval(() => {
    const line = helper
      .output()
      .stderr.trimEnd()
      .split("\n")
      .at(-1)
      ?.slice(-200);
    progress(
      `${phase.name} (${String(Math.round((Date.now() - startedAt) / 1000))} s)${line === undefined || line === "" ? "" : `: ${line}`}`,
    );
  }, intervalMs);
};

const connectDriver = async (
  mcpUrl: string,
  signal: AbortSignal,
): Promise<StructuredContentMcpClient> => {
  const client = new StructuredContentMcpClient({
    name: "rea-build-computer",
    version: "1",
  });
  const transport: StreamableHTTPClientTransport =
    new StreamableHTTPClientTransport(new URL(mcpUrl), {
      requestInit: { redirect: "error" },
      fetch: async (input, init) =>
        validateMcpHttpResponse(
          await fetch(input, init),
          () => {
            void transport.close().catch(() => undefined);
          },
          {
            label: "agentenv driver MCP",
            maxMessageBytes: MCP_HTTP_MAX_MESSAGE_BYTES,
          },
        ),
    });
  await client.connect(transport, { timeout: REQUEST_TIMEOUT_MS, signal });
  return client;
};

export class AppDataRefusal extends Error {
  readonly _tag = "AppDataRefusal" as const;

  constructor(
    readonly method: "data/get" | "data/reset",
    readonly appMessage: string,
  ) {
    super(`${method} failed: ${appMessage}`);
    this.name = "AppDataRefusal";
  }
}

export class AgentEnvComputer implements ControlledComputer {
  readonly sandboxId: string;
  readonly #baseUrl: string;
  readonly #token: string | null;
  readonly #helper: ComputerHelper;
  readonly #client: StructuredContentMcpClient;

  private constructor(parts: {
    readonly sandboxId: string;
    readonly baseUrl: string;
    readonly token: string | null;
    readonly helper: ComputerHelper;
    readonly client: StructuredContentMcpClient;
  }) {
    this.sandboxId = parts.sandboxId;
    this.#baseUrl = parts.baseUrl;
    this.#token = parts.token;
    this.#helper = parts.helper;
    this.#client = parts.client;
  }

  static async connect(
    helper: ComputerHelper,
    signal: AbortSignal,
    progress?: (message: string) => void,
    timing: ComputerStartTiming = COMPUTER_START_TIMING,
  ): Promise<{
    readonly computer: AgentEnvComputer;
    readonly frame: DriverResult;
  }> {
    const phase = { name: "agentenv is deploying the computer" };
    const heartbeat = progressHeartbeat(
      helper,
      phase,
      progress,
      timing.progressMs,
    );
    try {
      return await AgentEnvComputer.#connect(
        helper,
        signal,
        phase,
        timing.drawnWaitMs,
      );
    } finally {
      clearInterval(heartbeat);
    }
  }

  static async #connect(
    helper: ComputerHelper,
    signal: AbortSignal,
    phase: { name: string },
    drawnWaitMs: number,
  ): ReturnType<typeof AgentEnvComputer.connect> {
    const handshake = await helper.handshake(signal);
    if (handshake === undefined || "error" in handshake)
      throw new ComputerStartFailure(
        `agentenv did not bring the computer up: ${handshake?.error ?? "its helper ended without a handshake"}.`,
        "Read the helper's output; `agent-env run <bundle> --task smoke --no-emulate` reproduces the deploy.",
        {
          reason: helperWasNotReady(handshake?.error)
            ? "not_ready"
            : "handshake",
        },
      );
    phase.name = "waiting for the computer's readiness checks";
    let client: StructuredContentMcpClient | undefined;
    let stage: "readiness" | undefined;
    try {
      client = await connectDriver(handshake.mcp_url, signal);
      const computer = new AgentEnvComputer({
        sandboxId: handshake.sandbox_id,
        baseUrl: handshake.base_url.replace(/\/+$/u, ""),
        token: handshake.control_token,
        helper,
        client,
      });
      stage = "readiness";
      await computer.#waitReady(signal);
      stage = undefined;
      phase.name = "waiting for the desktop to draw";
      const frame = await drawnScreenshot(
        (retry) => computer.callTool("computer_screenshot", {}, retry),
        signal,
        drawnWaitMs,
      );
      return { computer, frame };
    } catch (cause: unknown) {
      await client?.close().catch(() => undefined);
      if (isAborted(signal)) throw signal.reason;
      if (cause instanceof ComputerStartFailure) throw cause;
      throw new ComputerStartFailure(
        `The computer came up but REA could not use it: ${errorMessage(cause)}`,
        undefined,
        { cause, reason: stage === "readiness" ? "not_ready" : "unusable" },
      );
    }
  }

  async callTool(
    name: string,
    args: Readonly<Record<string, JsonValue>>,
    signal: AbortSignal,
  ): Promise<DriverResult> {
    const result = await this.#client.callTool(
      { name, arguments: args },
      { timeout: REQUEST_TIMEOUT_MS, signal },
    );
    const structured = ownedJsonObjectSchema.safeParse(
      result.structuredContent,
    );
    return {
      isError: result.isError === true,
      content: result.content.map((block) =>
        ownedJsonObjectSchema.parse(block),
      ),
      structured: structured.success ? structured.data : null,
    };
  }

  async startRecording(requestId: string, signal?: AbortSignal) {
    return recordingStartSchema.parse(
      await this.#request(
        "/agentenv/ext/computer-recording/start",
        { request_id: requestId },
        signal,
      ),
    );
  }

  async endRecording(
    id: string,
    signal?: AbortSignal,
  ): Promise<RecordingManifest> {
    return recordingManifestSchema.parse(
      await this.#request(
        "/agentenv/ext/computer-recording/end",
        { recording_id: id },
        signal,
      ),
    );
  }

  async recordingSegments(
    manifest: RecordingManifest,
    signal?: AbortSignal,
    maxBytes = Math.floor(getHeapStatistics().heap_size_limit / 4),
  ): Promise<readonly { readonly path: string; readonly bytes: Buffer }[]> {
    const total = manifest.segments.reduce(
      (sum, segment) => sum + segment.bytes,
      0,
    );
    if (total > maxBytes)
      throw new Error(
        `Recording ${manifest.recording_id} holds ${String(total)} bytes, more than the ${String(maxBytes)} REA reads into memory for one recording; end recordings sooner so each stays smaller.`,
      );
    const segments: { readonly path: string; readonly bytes: Buffer }[] = [];
    for (const segment of manifest.segments)
      segments.push({
        path: segment.path,
        bytes: await this.#segment(segment, signal),
      });
    return segments;
  }

  async #segment(
    segment: RecordingManifest["segments"][number],
    signal: AbortSignal | undefined,
  ): Promise<Buffer> {
    const path = `${RECORDINGS}/${segment.path}`;
    const answer = dataGetSchema.parse(
      await this.#request(
        "/agentenv",
        {
          jsonrpc: "2.0",
          id: segment.index + 1,
          method: "data/get",
          params: { paths: [path] },
        },
        signal,
        {
          limit: {
            bytes: Math.ceil(segment.bytes / 3) * 4 + ENVELOPE_BYTES,
            what: `The computer's answer for recording segment ${segment.path}`,
          },
        },
      ),
    );
    if ("error" in answer)
      throw new Error(
        `data/get of recording segment ${segment.path} failed: ${this.redacted(answer.error.message)}`,
      );
    const encoded = answer.result.parts.find(
      (part) => part.metadata?.[DATA_OBJECTS]?.path === path,
    )?.file?.bytes;
    const bytes =
      encoded === undefined ? undefined : Buffer.from(encoded, "base64");
    if (bytes?.length !== segment.bytes || sha256Hex(bytes) !== segment.sha256)
      throw new Error(
        `Recording segment ${segment.path} is missing or differs from its manifest.`,
      );
    return bytes;
  }

  async addHomeFiles(
    files: ReadonlyMap<string, Buffer>,
    signal?: AbortSignal,
  ): Promise<void> {
    await writeHomeFiles(
      (body) => this.#request("/agentenv", body, signal),
      (text) => this.redacted(text),
      files,
    );
  }

  async homeFiles(
    paths: readonly string[],
    bytes: number,
    signal?: AbortSignal,
  ): Promise<ReadonlyMap<string, Buffer>> {
    const ceiling = guestFileAnswerCeiling();
    const refusal = guestFileAnswerRefusal(bytes, paths.length, ceiling);
    if (refusal !== undefined) throw refusal;
    const limit = {
      bytes: Math.min(
        guestFileAnswerBytes(bytes, paths.length),
        guestFileAnswerWorkingBytes(ceiling),
      ),
      what: `The computer's answer for ${paths.join(", ")}`,
    };
    const retained = retainGuestFiles(
      await readHomeFiles(
        (body) => this.#request("/agentenv", body, signal, { limit }),
        (text) => this.redacted(text),
        paths,
      ),
      bytes,
      paths.length,
      ceiling,
    );
    if (!retained.ok) throw retained.error;
    return retained.files;
  }

  async exec(
    argv: readonly string[],
    timeoutS: number,
    signal?: AbortSignal,
    requestId: string = randomUUID(),
  ): Promise<ComputerCommandResult> {
    const result = execSchema.parse(
      await this.#request(
        "/agentenv/ext/computer-exec/run",
        { argv, request_id: requestId, timeout_s: timeoutS },
        signal,
        {
          limit: {
            bytes: EXEC_RESPONSE_BYTES,
            what: `The computer's answer to ${argv[0] ?? "a command"}`,
          },
          timeoutMs: (timeoutS + 30) * 1000,
        },
      ),
    );
    return {
      ...result,
      stdout: this.redacted(result.stdout),
      stderr: this.redacted(result.stderr),
    };
  }

  async appData(
    method: "data/get" | "data/reset",
    signal?: AbortSignal,
  ): Promise<readonly unknown[]> {
    const card = cardSchema.parse(
      await this.#request("/.well-known/agent-env.json", undefined, signal),
    );
    const [app, ...others] = card.children_environments ?? [];
    if (app === undefined || others.length > 0)
      throw new Error(
        `The computer lists ${String(card.children_environments?.length ?? 0)} apps; REA reads a computer with one app.`,
      );
    const path = new URL(app.url ?? `/svc/${app.name}/agentenv`, this.#baseUrl)
      .pathname;
    const answer = rpcSchema.parse(
      await this.#request(
        path,
        { jsonrpc: "2.0", id: 1, method, params: {} },
        signal,
        {
          limit: {
            bytes: heapQuarter(),
            what: `The ${app.name} app's ${method} answer`,
          },
        },
      ),
    );
    if ("error" in answer)
      throw new AppDataRefusal(method, this.redacted(answer.error.message));
    return method === "data/get"
      ? z.object({ parts: z.array(z.unknown()) }).parse(answer.result).parts
      : [];
  }

  async waitUntilReady(signal: AbortSignal): Promise<void> {
    await this.#waitReady(signal);
  }

  async close(): Promise<ComputerRelease> {
    await this.#client.close().catch(() => undefined);
    return this.#helper.release();
  }

  async #waitReady(signal: AbortSignal): Promise<void> {
    const deadline = Deadline.after(READY_TIMEOUT_MS);
    for (;;) {
      const status = readinessSchema.parse(
        await this.#request(
          "/agentenv/ext/computer-ready/status",
          undefined,
          signal,
        ),
      );
      if (status.ready) return;
      const waiting = status.checks.filter((check) => !check.ok);
      const failed = waiting.find((check) => check.final === true);
      if (failed !== undefined || deadline.expired())
        throw new ComputerStartFailure(
          this.redacted(
            failed === undefined
              ? `The computer was not ready within ${String(READY_TIMEOUT_MS / 1000)} s; waiting on ${waiting.map((check) => check.name).join(", ")}.`
              : `The computer's ${failed.name} check failed: ${failed.detail ?? "no detail"}.`,
          ),
          "Read the helper's output; `agent-env run <bundle> --task smoke --no-emulate` reproduces the deploy.",
          { reason: "not_ready" },
        );
      await delay(500, undefined, { signal });
    }
  }

  redacted(text: string): string {
    return this.#token === null
      ? text
      : redactExplicitText(text, [this.#token], {
          replacement: "[control token]",
        });
  }

  async #request(
    path: string,
    body: unknown,
    signal: AbortSignal | undefined,
    bounds: RequestBounds = {},
  ): Promise<unknown> {
    const limit = bounds.limit ?? {
      bytes: CONTROL_RESPONSE_BYTES,
      what: `The computer's answer to ${path}`,
    };
    const timeout = AbortSignal.timeout(bounds.timeoutMs ?? REQUEST_TIMEOUT_MS);
    const url = `${this.#baseUrl}${path}`;
    const init = {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(this.#token === null
          ? {}
          : { authorization: `Bearer ${this.#token}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    const deadline =
      signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
    const response: HttpReply =
      bounds.timeoutMs === undefined
        ? await fetch(url, { ...init, redirect: "error", signal: deadline })
        : await awaitHttpReply(new URL(url), init, deadline);
    const text = await readBounded(response, limit.bytes, limit.what);
    if (response.status < 200 || response.status > 299)
      throw new Error(
        `The computer answered ${path} with HTTP ${String(response.status)}: ${this.redacted(text).slice(0, 512)}`,
      );
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(
        `The computer answered ${path} with invalid JSON: ${this.redacted(text).slice(0, 512)}`,
      );
    }
  }
}
