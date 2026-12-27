import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";

import { DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT } from "../../../src/contracts/evm/solidityAbiPayloadToolContracts.js";
import { createTestTempDirectory } from "../../fixtures/temporaryDirectory.js";
import { cliTest } from "../../support/cli/cliFixture.js";

const TRANSFER =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const topic = (value: number) => `0x${String(value).padStart(64, "0")}`;
const MAXIMUM = (1n << 256n) - 1n;

cliTest(
  "decodes the same ABI payload through CLI and stdio MCP",
  async ({ cli }) => {
    const root = await createTestTempDirectory("rea-solidity-abi-cli-");
    const abi_path = join(root, "abi.json");
    const path = join(root, "data.hex");
    const topics = [TRANSFER, topic(1), topic(2)];
    await writeFile(
      abi_path,
      JSON.stringify([
        {
          type: "event",
          name: "Transfer",
          inputs: [
            { name: "from", type: "address", indexed: true },
            { name: "to", type: "address", indexed: true },
            { name: "value", type: "uint256", indexed: false },
          ],
        },
      ]),
    );
    await writeFile(path, `0x${MAXIMUM.toString(16)}`);
    const result = await cli.run({
      arguments: [
        "decode-solidity-abi-payload",
        abi_path,
        path,
        "hex",
        "event_log",
        ...topics.flatMap((value) => ["--topics", value]),
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    const call = await cli.sharedMcpCall?.();
    if (call === undefined) throw new Error("Expected a stdio MCP session");
    const response = await call("decode_solidity_abi_payload", {
      abi_path,
      path,
      encoding: "hex",
      role: "event_log",
      topics,
    });
    expect(response.isError, JSON.stringify(response)).not.toBe(true);
    const [fromCli, fromMcp] = [result.json, response.structuredContent].map(
      (value) => DECODE_SOLIDITY_ABI_PAYLOAD_CONTRACT.outputSchema.parse(value),
    );
    expect(fromCli?.normalized_result).toEqual(fromMcp?.normalized_result);
    expect(fromCli?.parameters).toEqual(fromMcp?.parameters);
    expect(fromMcp?.parameters).not.toHaveProperty("max_decoded_words");
    expect(fromMcp?.normalized_result).toMatchObject({
      match: "unique",
      candidates: [
        {
          signature: "Transfer(address,address,uint256)",
          values: [
            {
              path: "value",
              content: { kind: "integer", value: MAXIMUM.toString() },
            },
          ],
        },
      ],
    });
  },
);
