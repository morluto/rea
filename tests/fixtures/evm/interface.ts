import { createHash } from "node:crypto";
import { EVMOLE_VERSION } from "../../../src/evm/EvmoleProviderIdentity.js";
import { createAnalysisExecution } from "../../../src/ports/AnalysisProvider.js";
import type { EvmInterfaceExecution } from "../../../src/ports/evm/EvmInterfacePort.js";
import type { EvmInterface } from "../../../src/domain/evm/evmInterface.js";

type ConcreteEvmFixture = Omit<
  EvmInterface,
  "bytecode" | "compiler_artifact" | "inference_status"
> & {
  bytecode: Omit<EvmInterface["bytecode"], "sha256" | "bytes" | "hex"> & {
    sha256: string;
    bytes: number;
    hex: string;
  };
};

export const evmInterfaceFixture = (
  path = "/artifacts/source-owned.hex",
): ConcreteEvmFixture => ({
  artifact: { path, sha256: "a".repeat(64), bytes: 10, encoding: "hex" },
  bytecode: {
    sha256: createHash("sha256")
      .update(Buffer.from("60006000f3", "hex"))
      .digest("hex"),
    bytes: 5,
    hex: "60006000f3",
    digest_algorithm: "sha256",
    kind: "unknown",
    deployment_authenticity: "unknown",
    hardfork: "unknown",
    metadata: null,
  },
  evidence_kind: "inferred",
  functions: [],
  discovery_completeness: "unknown",
  runtime_execution: "not-performed",
  diagnostics: { stdout: "", stderr: "", truncated: false },
  limitations: ["Interface completeness remains unknown."],
});

export const evmInterfaceExecution = (
  value: EvmInterface = evmInterfaceFixture(),
): EvmInterfaceExecution => {
  return createAnalysisExecution(
    value,
    { id: "fixture-evm", name: "Source-owned EVM seam", version: "1" },
    {
      rawResult: { functions: [] },
      subject: {
        path: value.artifact.path,
        format: "file",
        sha256: value.artifact.sha256,
      },
      limitations: value.limitations,
      locations: [{ kind: "artifact-path", path: value.artifact.path }],
    },
  );
};

export const emptyEvmoleReplyJson = () => {
  const bytes = Buffer.from("60006000f3", "hex");
  return JSON.stringify({
    ok: true,
    version: EVMOLE_VERSION,
    bytecode: {
      sha256: createHash("sha256").update(bytes).digest("hex"),
      bytes: bytes.length,
      hex: bytes.toString("hex"),
    },
    raw: { functions: [] },
  });
};
