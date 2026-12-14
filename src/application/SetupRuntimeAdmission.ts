import { err, ok, type Result } from "../domain/result.js";
import {
  javaScriptRuntime,
  supportsJavaScriptRuntime,
  type JavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import { assertSetupActive } from "../domain/setupCancellation.js";
import { execFileOutput } from "../process/ExecFileOutput.js";
import type { ClientRegistrationExpectation } from "./ClientRegistrationIdentity.js";

/** Inspect exactly the executable setup will write, with no shell or package lookup. */
export const admitSetupRuntime = async (
  executable: string,
  selected: JavaScriptRuntime["id"],
  environment: Readonly<NodeJS.ProcessEnv>,
  signal?: AbortSignal,
  run: typeof execFileOutput = execFileOutput,
): Promise<
  Result<ClientRegistrationExpectation, { readonly remediation: string }>
> => {
  const refuse = (detail: string) =>
    err({
      remediation: `The selected ${selected} runtime ${detail}. Install a supported ${selected} on PATH, or select the current runtime, then retry setup.`,
    });
  assertSetupActive(signal);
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
          timeout: 5_000,
          maxBuffer: 4_096,
          stopSignal: "SIGTERM",
          ...(signal === undefined ? {} : { signal }),
        },
      )
    ).stdout;
  } catch {
    assertSetupActive(signal);
    return refuse("could not report its version");
  }
  assertSetupActive(signal);
  let versions: unknown;
  try {
    versions = JSON.parse(output);
  } catch {
    return refuse("returned an invalid version report");
  }
  if (
    typeof versions !== "object" ||
    versions === null ||
    !("node" in versions) ||
    typeof versions.node !== "string" ||
    ("bun" in versions && typeof versions.bun !== "string")
  )
    return refuse("returned an invalid version report");
  const runtime = javaScriptRuntime({
    node: versions.node,
    ...("bun" in versions ? { bun: versions.bun as string } : {}),
  });
  if (runtime.id !== selected) return refuse(`reported ${runtime.id} instead`);
  if (!supportsJavaScriptRuntime(runtime)) return refuse("is not supported");
  return ok({ executable, runtime: runtime.id });
};
