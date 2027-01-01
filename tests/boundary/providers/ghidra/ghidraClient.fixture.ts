import { spawn, type ChildProcess } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ok } from "../../../../src/domain/result.js";
import type {
  GhidraLaunchSession,
  GhidraLauncher,
} from "../../../../src/ghidra/GhidraLauncher.js";
import { publishGhidraTestEndpoint } from "../../../fixtures/ghidraRuntime.js";
import { phaseArrival } from "../../../support/lifecycleHarness.js";

export const ghidraFixturePath = fileURLToPath(
  new URL("../../../fixtures/fakeGhidra.mjs", import.meta.url),
);

type FixtureMode =
  | "gated_endpoint"
  | "checkpoint"
  | "checkpoint_fail_close"
  | "checkpoint_hang_edit"
  | "checkpoint_hold_startup"
  | "checkpoint_hold_close"
  | "checkpoint_hold_close_hang_tool"
  | "checkpoint_hang_tool"
  | "unicode_search"
  | "reject_first_connection"
  | "reject_all_connections"
  | "success"
  | "fragmented"
  | "invalid_utf8"
  | "invalid_utf8_split"
  | "invalid_utf8_end"
  | "valid_utf8_end"
  | "valid_then_invalid"
  | "valid_then_invalid_split"
  | "oversized_result"
  | "wrong_identity"
  | "malformed"
  | "contradictory"
  | "future_id"
  | "analysis_timeout"
  | "remote_error"
  | "decompile_timed_out"
  | "remote_startup_error"
  | "import_identity_unavailable"
  | "import_identity_mismatch"
  | "late_identity_failure"
  | "shutdown_error"
  | "delayed_shutdown_exit"
  | "invalid_shutdown_ack"
  | "missing_shutdown_ack"
  | "hang_after_start"
  | "hang_tools"
  | "interruptible_tools"
  | "interruptible_tools_reply_success"
  | "type_reference_cancel_partial"
  | "exit_tools"
  | "silent"
  | "exit"
  | "old_oom_then_malformed"
  | "prefix_cut_identifier_exit_tools"
  | "oom_exit_tools"
  | "sigkill_tools"
  | "sigkill_after_first_tool"
  | "flood_then_oom_exit_tools"
  | "flood_then_exit_tools"
  | "flood_then_malformed"
  | "flood_silent"
  | "diagnostic_output";

export class GhidraFixtureLauncher implements GhidraLauncher {
  #notifyStarted: ((child: ChildProcess) => void) | undefined;
  readonly started = new Promise<ChildProcess>((resolve) => {
    this.#notifyStarted = resolve;
  });
  readonly runtimeRoots: string[] = [];
  readonly endpointPaths: string[] = [];
  readonly tokens: string[] = [];
  readonly processes: ChildProcess[] = [];
  readonly requests: string[] = [];
  readonly packedPrograms: GhidraLaunchSession["packedProgram"][] = [];
  readonly checkpointHold = phaseArrival();
  readonly endpointOpen = phaseArrival<ChildProcess>();
  readonly handshakeReports: Record<string, unknown>[] = [];

  constructor(
    public mode: FixtureMode = "success",
    readonly existingProject = false,
  ) {}

  async launch(
    session: GhidraLaunchSession,
    options?: { readonly signal?: AbortSignal },
  ) {
    const preparedEndpoint =
      session.transport === "authenticated-loopback-tcp" &&
      this.mode !== "silent" &&
      this.mode !== "flood_silent" &&
      this.mode !== "exit";
    if (preparedEndpoint)
      await publishGhidraTestEndpoint({ path: session.runtimeRoot }, "");
    this.packedPrograms.push(session.packedProgram);
    this.runtimeRoots.push(session.runtimeRoot);
    this.endpointPaths.push(session.endpointPath);
    this.tokens.push(session.token);
    const projectRoot = join(session.runtimeRoot, "project");
    await mkdir(projectRoot, { recursive: true });
    const process_ = spawn(process.execPath, [ghidraFixturePath], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...process.env,
        REA_GHIDRA_FIXTURE_CONFIG: JSON.stringify({
          endpointPath: session.endpointPath,
          token: session.token,
          runId: session.runId,
          providerVersion: session.providerVersion,
          profileDigest: session.profileDigest,
          targetSha256: session.targetSha256,
          transport: session.transport,
          mode: this.mode,
          existingProject: this.existingProject,
          handshakeReports: this.handshakeReports.shift(),
          preparedEndpoint,
        }),
      },
    });
    process_.on("message", (value: unknown) => {
      if (typeof value === "object" && value !== null && "event" in value) {
        if (value.event === "checkpoint-held") this.checkpointHold.arrive();
        if (value.event === "endpoint-open") this.endpointOpen.arrive(process_);
      }
      if (
        typeof value === "object" &&
        value !== null &&
        "method" in value &&
        typeof value.method === "string"
      )
        this.requests.push(value.method);
    });
    this.processes.push(process_);
    process_.once("spawn", () => this.#notifyStarted?.(process_));
    if (preparedEndpoint) await waitForPublication(process_, options?.signal);
    return ok({
      process: process_,
      ownsProcessLifetime: true as const,
      projectRoot,
      ghidraLogPath: join(session.runtimeRoot, "ghidra.log"),
      scriptLogPath: join(session.runtimeRoot, "script.log"),
    });
  }
}

const waitForPublication = (child: ChildProcess, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const finish = () => {
      child.off("message", onMessage);
      child.off("exit", finish);
      child.off("error", finish);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const onMessage = (value: unknown) => {
      if (
        typeof value === "object" &&
        value !== null &&
        "event" in value &&
        value.event === "fixture-ready"
      )
        finish();
    };
    child.on("message", onMessage);
    child.once("exit", finish);
    child.once("error", finish);
    signal?.addEventListener("abort", finish, { once: true });
    if (signal?.aborted) finish();
  });
