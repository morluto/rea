import {
  MAX_NODE_TIMER_DELAY_MS,
  timerDurationMsSchema,
} from "../domain/analysisResourceLimits.js";
import { DEFAULT_SETUP_RUNTIME_DISCOVERY_TIMEOUT_MS } from "./SetupTypes.js";
import { err, ok, type Result } from "../domain/result.js";
import {
  javaScriptRuntime,
  supportsJavaScriptRuntime,
  type JavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import { assertSetupActive } from "../domain/setupCancellation.js";
import { execFileOutput } from "../process/ExecFileOutput.js";
import type { ClientRegistrationExpectation } from "./ClientRegistrationIdentity.js";

export type SetupRuntimeAdmissionFailure =
  | {
      readonly kind:
        | "invalid_timeout"
        | "unavailable"
        | "probe_failed"
        | "invalid_report"
        | "wrong_runtime"
        | "unsupported";
      readonly remediation: string;
    }
  | {
      readonly kind: "timeout";
      readonly timeoutMs: number;
      readonly remediation: string;
    };

interface SetupRuntimeAdmissionOptions {
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
}

/** Inspect exactly the executable setup will write, with no shell or package lookup. */
export const admitSetupRuntime = async (
  executable: string,
  selected: JavaScriptRuntime["id"],
  environment: Readonly<NodeJS.ProcessEnv>,
  options: SetupRuntimeAdmissionOptions = {},
  run: typeof execFileOutput = execFileOutput,
): Promise<
  Result<ClientRegistrationExpectation, SetupRuntimeAdmissionFailure>
> => {
  const { signal } = options;
  const refuse = (
    kind: Exclude<SetupRuntimeAdmissionFailure["kind"], "timeout">,
    detail: string,
  ) =>
    err({
      kind,
      remediation: `The selected ${selected} runtime ${detail}. Install a supported ${selected} on PATH, or select the current runtime, then retry setup.`,
    });
  assertSetupActive(signal);
  const timeout = timerDurationMsSchema.safeParse(
    options.timeoutMs ?? DEFAULT_SETUP_RUNTIME_DISCOVERY_TIMEOUT_MS,
  );
  if (!timeout.success)
    return err({
      kind: "invalid_timeout",
      remediation: `Choose a whole-millisecond --runtime-discovery-timeout-ms from 1 to ${MAX_NODE_TIMER_DELAY_MS}, then retry setup.`,
    });
  let output: string;
  try {
    output = (
      await run(
        executable,
        [
          "-e",
          "process.stdout.write(JSON.stringify({node:process.versions.node,bun:process.versions.bun}))",
        ],
        {
          env: environment,
          timeout: timeout.data,
          maxBuffer: 4_096,
          stopSignal: "SIGTERM",
          ...(signal === undefined ? {} : { signal }),
        },
      )
    ).stdout;
  } catch (cause: unknown) {
    assertSetupActive(signal);
    const code =
      typeof cause === "object" && cause !== null && "code" in cause
        ? cause.code
        : undefined;
    if (code === "ETIMEDOUT")
      return err({
        kind: "timeout",
        timeoutMs: timeout.data,
        remediation:
          `Selected ${selected === "bun" ? "Bun" : "Node.js"} runtime discovery timed out after ${timeout.data} ms. ` +
          (timeout.data < MAX_NODE_TIMER_DELAY_MS
            ? "Retry with a larger --runtime-discovery-timeout-ms, or select the current runtime."
            : "Select the current runtime or another working installation."),
      });
    return code === "ENOENT"
      ? refuse("unavailable", "could not be started")
      : refuse("probe_failed", "could not report its version");
  }
  assertSetupActive(signal);
  let versions: unknown;
  try {
    versions = JSON.parse(output);
  } catch {
    return refuse("invalid_report", "returned an invalid version report");
  }
  if (
    typeof versions !== "object" ||
    versions === null ||
    !("node" in versions) ||
    typeof versions.node !== "string" ||
    ("bun" in versions && typeof versions.bun !== "string")
  )
    return refuse("invalid_report", "returned an invalid version report");
  const runtime = javaScriptRuntime({
    node: versions.node,
    ...("bun" in versions ? { bun: versions.bun as string } : {}),
  });
  if (runtime.id !== selected)
    return refuse("wrong_runtime", `reported ${runtime.id} instead`);
  if (!supportsJavaScriptRuntime(runtime))
    return refuse("unsupported", "is not supported");
  return ok({ executable, runtime: runtime.id });
};
