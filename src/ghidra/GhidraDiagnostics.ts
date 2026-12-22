import { z } from "zod";

import type { JsonValue } from "../domain/jsonValue.js";
import { utf8TailExcerpt } from "../domain/utf8Excerpt.js";
import {
  redactExplicitOutput,
  redactExplicitText,
} from "../domain/explicitSensitiveValues.js";
import type {
  ProviderProcessOutputSince,
  ProviderProcessSnapshot,
} from "../process/ProviderProcess.js";
import { runtimeExhaustion } from "../process/RuntimeExhaustion.js";
import type { GhidraLaunch } from "./GhidraLauncher.js";
import type { GhidraTransportKind } from "./GhidraTransport.js";

export const GHIDRA_PROCESS_DIAGNOSTIC_BYTES = 8 * 1024 * 1024;

export const GHIDRA_DIAGNOSTIC_EXCERPT_BYTES = 64 * 1024;
const LAUNCHER_LINE_CHARACTERS = 4096;

export type GhidraDiagnosticsScope = "session" | "request";

export interface GhidraDiagnosticsOptions {
  readonly scope?: GhidraDiagnosticsScope;
  readonly targetPath: string;
  readonly targetSha256: string;
  readonly targetAdmission?: JsonValue;
  readonly transport: GhidraTransportKind;
  readonly providerVersion: string;
  readonly profileDigest: string;
  readonly runId?: string;
  readonly runtimeRoot?: string;
  readonly socketRoot?: string;
  readonly endpointPath?: string;
  readonly launch?: GhidraLaunch;
  readonly snapshot?: ProviderProcessSnapshot;
  readonly token?: string;
  readonly previous: Readonly<Record<string, JsonValue>>;
  readonly failure_output?: JsonValue;
}

export const createGhidraDiagnostics = (
  options: GhidraDiagnosticsOptions,
): Readonly<Record<string, JsonValue>> => {
  if (
    options.runtimeRoot === undefined &&
    options.launch === undefined &&
    Object.keys(options.previous).length > 0
  ) {
    const history: Record<string, JsonValue> = { ...options.previous };
    delete history.failure_output;
    if (options.scope === "request") {
      delete history.stdout;
      delete history.stderr;
      delete history.launch_support;
      history.diagnostic_scope = "request";
    }
    return history;
  }
  return {
    ...(options.scope === "request" ? { diagnostic_scope: "request" } : {}),
    target_path: options.targetPath,
    target_sha256: options.targetSha256,
    ...(options.targetAdmission === undefined
      ? {}
      : { target_admission: options.targetAdmission }),
    transport: options.transport,
    provider_version: options.providerVersion,
    profile_digest: options.profileDigest,
    ...(options.runId === undefined ? {} : { run_id: options.runId }),
    ...(options.runtimeRoot === undefined
      ? {}
      : { runtime_root: options.runtimeRoot }),
    ...(options.socketRoot === undefined
      ? {}
      : { socket_root: options.socketRoot }),
    ...(options.endpointPath === undefined
      ? {}
      : { endpoint_path: options.endpointPath }),
    ...(options.launch === undefined
      ? {}
      : {
          project_root: options.launch.projectRoot,
          ghidra_log_path: options.launch.ghidraLogPath,
          script_log_path: options.launch.scriptLogPath,
          process_id: options.launch.process.pid ?? null,
          ...(options.scope === "request" ||
          options.launch.launchSupport === undefined
            ? {}
            : {
                launch_support: options.launch.launchSupport.map((output) => ({
                  ...output,
                })),
              }),
        }),
    ...(options.launch?.configuredMaxHeap === undefined
      ? {}
      : {
          configured_jvm_max_heap: options.launch.configuredMaxHeap.value,
          configured_jvm_max_heap_source:
            options.launch.configuredMaxHeap.source,
        }),
    ...(options.snapshot === undefined
      ? {}
      : {
          exit_code: options.snapshot.exitCode ?? null,
          exit_signal: options.snapshot.signal ?? null,
          stop_requested: options.snapshot.stopRequested === true,
          diagnostic_truncated: options.snapshot.diagnosticTruncated === true,
          output_incomplete: options.snapshot.outputIncomplete === true,
          ...(options.scope === "request"
            ? {}
            : {
                stdout: ghidraDiagnosticStream(
                  options.snapshot.stdout,
                  options.token,
                ),
                stderr: ghidraDiagnosticStream(
                  options.snapshot.stderr,
                  options.token,
                ),
              }),
        }),
    ...(options.failure_output === undefined
      ? {}
      : { failure_output: options.failure_output }),
  };
};

export const ghidraFailureOutput = (
  scoped: ProviderProcessOutputSince,
  token: string | undefined,
  drainIncomplete: boolean,
): JsonValue => ({
  stdout: ghidraDiagnosticStream(scoped.snapshot.stdout, token),
  stderr: ghidraDiagnosticStream(scoped.snapshot.stderr, token),
  complete: scoped.complete && !drainIncomplete,
  launcher_failures: observedLauncherFailures(scoped, token),
  observed_oome: (scoped.markers ?? []).map((marker) => {
    const { area } = runtimeExhaustion("jvm", marker.stream, marker);
    return {
      stream: marker.stream,
      offset: marker.offset,
      ...(area === undefined ? {} : { area }),
      line: redactExplicitText(
        marker.line,
        token === undefined ? [] : [token],
        {
          cutOff: marker.trailingContextIncomplete === true,
        },
      ),
      line_complete: marker.trailingContextIncomplete !== true,
      ...(marker.truncated ? { truncated: true } : {}),
      ...(marker.invalidUtf8 === true ? { invalid_utf8: true } : {}),
    };
  }),
});

const GHIDRA_MISSING_PROGRAM = "Requested project program file(s) not found: ";

const JAVA_HOME_SAVE_DENIED =
  /FileNotFoundException:\s*(.*?java_home\.save)\s*\(Access is denied\)/iu;

const GHIDRA_PROJECT_NOT_OWNED = "NotOwnerException: Project is owned by ";

const GHIDRA_LOG_SOURCE_SUFFIX = /\s+\([A-Za-z_$][\w$]*\)\s*$/u;

const WINDOWS_COMMAND_TOO_LONG = /^The (?:command|input) line is too long\.$/u;

const GHIDRA_SETTING_REJECTED = "REA setting rejected: ";

export const GHIDRA_PRE_SCRIPT_SETTINGS = [
  "REA_GHIDRA_DISABLED_ANALYZERS",
  "REA_GHIDRA_ANALYZER_OPTIONS",
] as const;

const ghidraRejectedSettingSchema = z.strictObject({
  setting: z.enum(GHIDRA_PRE_SCRIPT_SETTINGS),
  constraint: z.string().min(1),
});

const rejectedSetting = (
  line: string,
): z.infer<typeof ghidraRejectedSettingSchema> | undefined => {
  const marker = line.indexOf(GHIDRA_SETTING_REJECTED);
  if (marker === -1) return undefined;
  const tail = line.slice(marker + GHIDRA_SETTING_REJECTED.length);
  const end = tail.lastIndexOf("}");
  if (end === -1) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(tail.slice(0, end + 1));
  } catch {
    return undefined;
  }
  const parsed = ghidraRejectedSettingSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

export type GhidraLauncherFailure =
  | {
      readonly kind: "missing_program";
      readonly stream: "stdout" | "stderr";
      readonly line: string;
      readonly requested: string;
    }
  | {
      readonly kind: "project_not_owned";
      readonly stream: "stdout" | "stderr";
      readonly line: string;
      readonly owner: string;
    }
  | {
      readonly kind: "setting_rejected";
      readonly stream: "stdout" | "stderr";
      readonly line: string;
      readonly setting: (typeof GHIDRA_PRE_SCRIPT_SETTINGS)[number];
      readonly constraint: string;
    }
  | {
      readonly kind: "java_home_save_denied";
      readonly stream: "stdout" | "stderr";
      readonly line: string;
      readonly path: string;
    }
  | {
      readonly kind: "command_too_long";
      readonly stream: "stdout" | "stderr";
      readonly line: string;
    };

export const ghidraLauncherFailure = (
  stream: "stdout" | "stderr",
  line: string,
): GhidraLauncherFailure | undefined => {
  const marker = line.indexOf(GHIDRA_MISSING_PROGRAM);
  if (marker !== -1)
    return {
      kind: "missing_program",
      stream,
      line,
      requested: line.slice(marker + GHIDRA_MISSING_PROGRAM.length),
    };
  const notOwned = line.indexOf(GHIDRA_PROJECT_NOT_OWNED);
  if (notOwned !== -1) {
    const owner = line
      .slice(notOwned + GHIDRA_PROJECT_NOT_OWNED.length)
      .replace(GHIDRA_LOG_SOURCE_SUFFIX, "")
      .trimEnd();
    if (owner !== "") return { kind: "project_not_owned", stream, line, owner };
  }
  if (WINDOWS_COMMAND_TOO_LONG.test(line.trim()))
    return { kind: "command_too_long", stream, line };
  const rejected = rejectedSetting(line);
  if (rejected !== undefined)
    return { kind: "setting_rejected", stream, line, ...rejected };
  const path = JAVA_HOME_SAVE_DENIED.exec(line)?.[1]?.trim();
  return path === undefined || path === ""
    ? undefined
    : { kind: "java_home_save_denied", stream, line, path };
};

export const ghidraMissingProgramNames = (
  failure: Extract<GhidraLauncherFailure, { kind: "missing_program" }>,
  programName: string,
): boolean =>
  failure.requested === programName ||
  failure.requested.startsWith(`${programName} `);

const LAUNCHER_FAILURE_LIMIT = Math.floor(
  GHIDRA_DIAGNOSTIC_EXCERPT_BYTES / LAUNCHER_LINE_CHARACTERS,
);

const observedLauncherFailures = (
  scoped: ProviderProcessOutputSince,
  token: string | undefined,
): JsonValue => {
  const failures: GhidraLauncherFailure[] = [];
  let truncated = false;
  for (const stream of ["stdout", "stderr"] as const) {
    const text = redactExplicitOutput(
      scoped.snapshot[stream],
      token === undefined ? [] : [token],
    );
    for (const line of text.split(/\r?\n/u)) {
      const failure = ghidraLauncherFailure(stream, line);
      if (failure === undefined) continue;
      if (
        line.length > LAUNCHER_LINE_CHARACTERS ||
        failures.length >= LAUNCHER_FAILURE_LIMIT
      ) {
        truncated = true;
        continue;
      }
      failures.push(failure);
    }
  }
  return { failures, truncated };
};

export const ghidraDiagnosticStream = (
  stream: ProviderProcessSnapshot["stdout"],
  token: string | undefined,
): JsonValue => {
  const excerpt = utf8TailExcerpt(
    redactExplicitOutput(stream, token === undefined ? [] : [token]),
    GHIDRA_DIAGNOSTIC_EXCERPT_BYTES,
  );
  return {
    text: excerpt.text,
    bytes: stream.observedBytes,
    retained_bytes: stream.bytes,
    ...(excerpt.truncated ? { text_bytes: excerpt.bytes } : {}),
    ...(stream.invalidUtf8 === true ? { invalid_utf8: true } : {}),
  };
};
