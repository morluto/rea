import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { contractInfo } from "evmole";
import { describe, expect, it } from "vitest";

import { createTestTempDirectory } from "../../tests/fixtures/temporaryDirectory.js";
import {
  disassembleEvmBytecode,
  inspectEvmInstructionsInputSchema,
} from "../domain/evm/evmInstructions.js";
import { EvmInstructionsProvider } from "./EvmInstructionsProvider.js";

const file = async (content: Uint8Array | string) => {
  const root = await createTestTempDirectory("rea-evm-instructions-");
  const path = join(root, "runtime.bin");
  await writeFile(path, content);
  return path;
};

const inspect = async (
  input: Record<string, unknown>,
  signal?: AbortSignal,
) => {
  const provider = new EvmInstructionsProvider();
  try {
    return await provider.inspect(
      inspectEvmInstructionsInputSchema.parse({
        encoding: "raw",
        fork: "cancun",
        ...input,
      }),
      signal === undefined ? undefined : { signal },
    );
  } finally {
    await provider.close();
  }
};

const sha256 = (content: string | Uint8Array) =>
  createHash("sha256").update(content).digest("hex");

describe("inspect_evm_instructions", () => {
  it("keeps carrier and decoded identities apart", async () => {
    const code = Buffer.from("6003565b00", "hex");
    const raw = await inspect({ path: await file(code) });
    const text = `0x${code.toString("hex")}\n`;
    const hex = await inspect({ path: await file(text), encoding: "hex" });
    if (!raw.ok || !hex.ok) throw new Error("expected both carriers to decode");
    expect(raw.value.artifact.sha256).toBe(sha256(code));
    expect(hex.value.artifact.sha256).toBe(sha256(text));
    expect(hex.value.bytecode).toEqual(raw.value.bytecode);
    expect(hex.value.instructions).toEqual(raw.value.instructions);
  });

  it("refuses an EOF container instead of decoding it", async () => {
    const result = await inspect({
      path: await file(Buffer.from("ef000101000402", "hex")),
    });
    expect(!result.ok && result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "unsupported", format: "evm-eof" },
    });
  });

  it("returns typed resource and cancellation failures", async () => {
    const path = await file(Buffer.from("6003565b00", "hex"));
    const limited = await inspect({ path, max_file_bytes: 3 });
    expect(!limited.ok && limited.error).toMatchObject({
      _tag: "AnalysisResourceConstraintError",
      limit: { parameter: "max_file_bytes", required_value: 5 },
    });
    const cancelled = await inspect({ path }, AbortSignal.abort());
    expect(!cancelled.ok && cancelled.error).toMatchObject({
      _tag: "AnalysisCancelledError",
    });
  });

  it("keeps the identity of malformed hex", async () => {
    const result = await inspect({ path: await file("0x0"), encoding: "hex" });
    expect(!result.ok && result.error).toMatchObject({
      _tag: "AnalysisTargetFailureError",
      failure: { kind: "malformed" },
      partialObservation: { sha256: sha256("0x0") },
    });
  });

  it("names every opcode through Cancun as EVMole does", () => {
    const CLZ_FROM_OSAKA = 0x1e;
    for (let byte = 0; byte < 256; byte++) {
      if (byte === CLZ_FROM_OSAKA) continue;
      const code = Buffer.concat([Buffer.from([byte]), Buffer.alloc(32)]);
      const [row] = disassembleEvmBytecode(code, "cancun").instructions;
      const [reference] =
        contractInfo(code.toString("hex"), { disassemble: true })
          .disassembled ?? [];
      expect([byte, row?.mnemonic ?? "?"]).toEqual([
        byte,
        reference?.[1].split(" ")[0],
      ]);
    }
  });
});
