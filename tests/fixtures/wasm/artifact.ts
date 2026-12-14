import { createHash } from "node:crypto";
import { createEvidence } from "../../../src/domain/evidence.js";
import type { WasmInterface } from "../../../src/domain/wasm/wasmInterface.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import type { WasmArtifactExecution } from "../../../src/ports/wasm/WasmArtifactPort.js";
import {
  WASM_TOOLS_SOURCE,
  WASM_TOOLS_SOURCE_COMMIT,
  WASM_TOOLS_VERSION,
  type WasmArtifact,
} from "../../../src/domain/wasm/wasmArtifact.js";
import { WASM_TOOLS_COMMAND_ARGUMENTS } from "../../../src/wasm/WasmToolsInvocation.js";
export const wasmArtifactFixture = (
  path = "/artifacts/module.wasm",
): WasmArtifact => ({
  artifact: { path, sha256: "a".repeat(64), bytes: 8 },
  validation: "valid" as const,
  sections: [],
  imports: [],
  exports: [],
  debug_name_metadata: "not-present",
  custom_section_warnings: [],
  headers: "",
  details: "",
  wat: {
    text: "(module)\n",
    sha256: createHash("sha256").update("(module)\n").digest("hex"),
    representation: "decoded-wat" as const,
  },
  tool_profile: {
    source: WASM_TOOLS_SOURCE,
    release: WASM_TOOLS_VERSION,
    source_commit: WASM_TOOLS_SOURCE_COMMIT,
    commands: WASM_TOOLS_COMMAND_ARGUMENTS.map((args) => ({
      tool: "wasm-tools" as const,
      path: "/tools/wasm-tools",
      sha256: "b".repeat(64),
      version_banner: `wasm-tools ${WASM_TOOLS_VERSION}\n`,
      arguments: [...args],
    })),
    timeout_ms: 30_000,
    output_budget_bytes: 32 * 1024 * 1024,
  },
  candidates: [{ path, sha256: "a".repeat(64), bytes: 8 }],
  glue: [],
  runtime_execution: "not-performed" as const,
  network_fetch: "not-performed" as const,
  limitations: ["Source-owned transport seam."],
});
export const wasmEvidenceFixture = (
  interfaceFacts?: WasmInterface,
  format: "file" | "pe" = "file",
) => {
  const report = wasmArtifactFixture();
  if (interfaceFacts !== undefined) report.interface = interfaceFacts;
  return createEvidence(
    {
      path: report.artifact.path,
      sha256: report.artifact.sha256,
      format,
    },
    { id: "fixture", name: "typed fixture", version: "1" },
    {
      operation: "inspect_wasm_artifact",
      parameters: { path: report.artifact.path },
      result: report,
      confidence: "observed",
    },
  );
};

export const wasmArtifactExecution = (
  value = wasmArtifactFixture(),
): WasmArtifactExecution => {
  return createAnalysisExecution(
    value,
    {
      id: "fixture-wasm-tools",
      name: "Source-owned wasm-tools seam",
      version: "1",
    },
    {
      subject: {
        path: value.artifact.path,
        format: "file",
        sha256: value.artifact.sha256,
      },
      limitations: value.limitations,
    },
  );
};

export const moduleWasmBytes = (): Buffer =>
  Buffer.from(
    "0061736d01000000010401600000020b0103656e7603666f6f0000030201000503010001071002066d656d6f727902000372756e00010a0601040010000b000c04746573747061796c6f6164000d046e616d650106010003666f6f",
    "hex",
  );
