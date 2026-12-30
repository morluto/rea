import { createHash } from "node:crypto";
import { open, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { closedAfterTest } from "../../tests/support/closedAfterTest.js";

import { expectDescriptorRetryCancellation } from "../../tests/fixtures/descriptorCloseFailure.js";
import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import { SolidityAbiPayloadService } from "../application/evm/SolidityAbiPayloadService.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { decodeSolidityAbiPayloadInputSchema } from "../domain/evm/solidityAbiPayload.js";
import { SOLIDITY_ABI_PAYLOAD_PROVIDER } from "../domain/investigationProviders.js";
import { ok } from "../domain/result.js";
import { SolidityAbiPayloadProvider } from "./SolidityAbiPayloadProvider.js";

const ABI = JSON.stringify({
  abi: [
    {
      type: "function",
      name: "balanceOf",
      inputs: [{ name: "owner", type: "address" }],
      outputs: [{ name: "", type: "uint256" }],
    },
    { type: "function", name: "old", inputs: [{ type: "uint" }] },
  ],
});
const PAYLOAD = `0x70a08231${"5".padStart(64, "0")}\n`;

vi.mock(import("node:fs/promises"), { spy: true });

const files = async (abi: string | Uint8Array, payload: string) => {
  const root = await createTestTempDirectory("rea-solidity-abi-");
  const abi_path = join(root, "abi.json");
  const path = join(root, "payload.hex");
  await writeFile(abi_path, abi);
  await writeFile(path, payload);
  return { abi_path, path, encoding: "hex", role: "calldata" };
};

const decode = async (input: Record<string, unknown>, signal?: AbortSignal) => {
  const provider = new SolidityAbiPayloadProvider();
  try {
    return await provider.inspect(
      decodeSolidityAbiPayloadInputSchema.parse(input),
      signal === undefined ? undefined : { signal },
    );
  } finally {
    await provider.close();
  }
};
const failure = async (...input: Parameters<typeof decode>) => {
  const result = await decode(...input);
  if (result.ok) throw new Error("Expected a failure");
  return result.error;
};

const sha256 = (content: string | Uint8Array) =>
  createHash("sha256").update(content).digest("hex");

describe("decode_solidity_abi_payload", () => {
  it("cancels while retrying a retained payload close and recovers both files", async () => {
    const input = decodeSolidityAbiPayloadInputSchema.parse(
      await files(ABI, PAYLOAD),
    );
    const recovered = await expectDescriptorRetryCancellation({
      openFile: vi.mocked(open),
      provider: new SolidityAbiPayloadProvider(),
      input,
      operation: "decode_solidity_abi_payload",
    });
    expect(await decode(input)).toEqual({ ok: true, value: recovered });
  });

  it("identifies both files, the decoded payload and rejected entries", async () => {
    const input = await files(ABI, PAYLOAD);
    const result = await decode(input);
    expect(result.ok && result.value).toMatchObject({
      artifact: {
        path: input.path,
        sha256: sha256(PAYLOAD),
        bytes: PAYLOAD.length,
        encoding: "hex",
      },
      payload: {
        role: "calldata",
        sha256: sha256(Buffer.from(PAYLOAD.trim().slice(2), "hex")),
        bytes: 36,
      },
      abi: {
        path: input.abi_path,
        sha256: sha256(ABI),
        shape: "artifact",
        entries: 2,
        rejected: [
          { index: 1, part: "entry", reason: "unknown_type", type: "uint" },
        ],
      },
      match: "unique",
      candidates: [{ signature: "balanceOf(address)", status: "decoded" }],
    });
  });

  it("records derived Evidence with both source files", async () => {
    const input = await files(ABI, PAYLOAD);
    const service = closedAfterTest(
      new SolidityAbiPayloadService(new SolidityAbiPayloadProvider()),
    );
    const result = await service.inspect(input);
    expect(result.ok && result.value).toMatchObject({
      operation: "decode_solidity_abi_payload",
      confidence: "derived",
      locations: [
        { kind: "artifact-path", path: input.path },
        { kind: "artifact-path", path: input.abi_path },
      ],
    });
  });

  it("rejects return data Evidence for a different selected function", async () => {
    const input = {
      ...(await files(ABI, `0x${"7".padStart(64, "0")}`)),
      role: "return_data" as const,
      function: "balanceOf(address)",
    };
    const decoded = await decode(input);
    if (!decoded.ok) throw decoded.error;
    const service = new SolidityAbiPayloadService({
      identity: SOLIDITY_ABI_PAYLOAD_PROVIDER,
      inspect: async () => ok(decoded.value),
    });

    expect(await service.inspect(input)).toMatchObject({
      ok: true,
      value: {
        normalized_result: {
          candidates: [{ signature: "balanceOf(address)" }],
        },
      },
    });
    expect(
      await service.inspect({ ...input, function: "totalSupply()" }),
    ).toMatchObject({
      ok: false,
      error: { _tag: "AnalysisOutputError" },
    });
  });

  it.each([
    ["malformed", "{"],
    ["malformed", Uint8Array.of(0xff)],
    ["malformed", '[{"name":"a","name":"b"}]'],
    ["unrecognized", "{}"],
    ["unrecognized", '{"abi":[],"output":{"abi":[]}}'],
  ])("refuses a %s ABI file and keeps its identity", async (kind, abi) => {
    const input = await files(abi, PAYLOAD);
    expect(await failure(input)).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      path: input.abi_path,
      failure: { kind, format: "solidity-abi" },
      partialObservation: { path: input.abi_path, sha256: sha256(abi) },
    });
  });

  it("names the payload in malformed hex and keeps the read ABI", async () => {
    const input = await files(ABI, "0x0");
    const error = await failure(input);
    expect(error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      path: input.path,
      failure: { kind: "malformed", format: "evm-abi-payload" },
      partialObservation: { path: input.path, sha256: sha256("0x0") },
    });
    expect(error.argumentObservations).toMatchObject([
      {
        argument: "abi_path",
        observation: { path: input.abi_path, sha256: sha256(ABI) },
      },
    ]);
  });

  it("names the field of a missing payload", async () => {
    const input = await files(ABI, PAYLOAD);
    const error = await failure({ ...input, path: "/rea-missing/payload.hex" });
    expect(projectAnalysisError(error).details).toMatchObject({
      issues: [{ path: ["path"] }],
    });
  });

  it("explains a function signature the ABI does not declare", async () => {
    const input = await files(ABI, PAYLOAD);
    const error = await failure({
      ...input,
      role: "return_data",
      function: "balanceOf(address owner)",
    });
    expect(error._tag).toBe("AnalysisInputError");
    expect(projectAnalysisError(error).details).toMatchObject({
      issues: [{ path: ["function"], reason: "invalid_value" }],
    });
  });

  it("returns typed resource and cancellation failures", async () => {
    const input = await files(ABI, PAYLOAD);
    for (const [parameter, value, required] of [
      ["max_abi_bytes", 3, { required_value: ABI.length }],
      ["max_file_bytes", 4, { required_value: PAYLOAD.length }],
      ["max_decoded_words", 1, {}],
    ] as const)
      expect(await failure({ ...input, [parameter]: value })).toMatchObject({
        _tag: "AnalysisResourceConstraintError",
        limit: { parameter, effective_value: value, ...required },
      });
    expect(await failure(input, AbortSignal.abort())).toMatchObject({
      _tag: "AnalysisCancelledError",
    });
  });
});
