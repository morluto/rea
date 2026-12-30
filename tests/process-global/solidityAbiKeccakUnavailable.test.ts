import { expect, it, vi } from "vitest";

vi.mock("node:crypto", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:crypto")>();
  return {
    ...original,
    createHash: (...arguments_: Parameters<typeof original.createHash>) => {
      if (arguments_[0] === "keccak-256")
        throw new Error("Digest method not supported");
      return original.createHash(...arguments_);
    },
  };
});

it("loads the tool catalog on a host without Keccak-256", async () => {
  const { TOOL_CONTRACT_GROUPS } =
    await import("../../src/contracts/toolContracts.js");
  expect(
    TOOL_CONTRACT_GROUPS.SOLIDITY_ABI_PAYLOAD_TOOL_CONTRACTS.map(
      ({ name }) => name,
    ),
  ).toEqual(["decode_solidity_abi_payload"]);
});

it("reports missing Keccak-256 instead of a file failure", async () => {
  const { SolidityAbiPayloadProvider } =
    await import("../../src/evm/SolidityAbiPayloadProvider.js");
  const { decodeSolidityAbiPayloadInputSchema } =
    await import("../../src/domain/evm/solidityAbiPayload.js");
  const provider = new SolidityAbiPayloadProvider();
  const result = await provider.inspect(
    decodeSolidityAbiPayloadInputSchema.parse({
      abi_path: "/rea-missing/abi.json",
      path: "/rea-missing/payload.hex",
      encoding: "hex",
      role: "revert_data",
    }),
  );
  await provider.close();
  expect(!result.ok && result.error).toMatchObject({
    _tag: "AnalysisCapabilityUnavailableError",
    retry: "change_first",
  });
});
