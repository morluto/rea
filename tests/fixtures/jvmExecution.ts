import type { JvmRequest } from "../../src/domain/jvm/jvmAnalysis.js";
import { ok } from "../../src/domain/result.js";
import { createAnalysisExecution } from "../../src/ports/AnalysisProvider.js";

export const jvmFixtureTarget = {
  path: "/targets/probe.jar",
  sha256: "a".repeat(64),
  bytes: 500,
};

export const jvmFixtureExecution = (
  request: JvmRequest,
  stderr = "check 🧩",
) => {
  const target = jvmFixtureTarget;
  const client = {
    command: "/tools/vineflower",
    command_source: "environment",
    version: "1.12.0",
  };
  const result =
    request.operation === "inspect_jvm_decompiler"
      ? { client }
      : {
          client,
          target,
          dependencies: [
            {
              path: "/targets/dependency.jar",
              sha256: "d".repeat(64),
              bytes: 30,
            },
          ],
          class_prefix: request.input.class_prefix ?? null,
          sources: [
            {
              path: "/analysis/probe/org/example/Probe.java",
              relative_path: "org/example/Probe.java",
              sha256: "b".repeat(64),
              bytes: 75,
            },
          ],
          manifest: {
            path: "/analysis/probe/manifest.json",
            sha256: "c".repeat(64),
            bytes: 200,
          },
          diagnostics: {
            stdout: "done",
            stderr,
            exit_code: 0,
            truncated: false,
          },
          source_inventory_complete: true,
          source_confidence: "inferred",
          compilation_status: "not_attempted",
          runtime_equivalence: "unknown",
          limitations: [
            "Emitted source inventory does not establish input-class coverage.",
          ],
        };
  return ok(
    createAnalysisExecution(
      result,
      { id: "vineflower", name: "Vineflower", version: "1.12.0" },
      request.operation === "inspect_jvm_decompiler"
        ? {}
        : { subject: { ...target, format: "zip" as const } },
    ),
  );
};
