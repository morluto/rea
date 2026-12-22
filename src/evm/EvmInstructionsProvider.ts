import {
  AnalysisTargetFailureError,
  unsupportedTarget,
} from "../domain/analysisErrorCore.js";
import {
  disassembleEvmBytecode,
  evmInstructionsBudgetLimit,
  type InspectEvmInstructionsInput,
} from "../domain/evm/evmInstructions.js";
import { EVM_INSTRUCTIONS_PROVIDER } from "../domain/investigationProviders.js";
import { err, ok } from "../domain/result.js";
import { sha256Hex } from "../kernel/sha256Hex.js";
import type { ExecutionOptions } from "../ports/AnalysisProvider.js";
import type { EvmInstructionsPort } from "../ports/evm/EvmInstructionsPort.js";
import { classifyProviderFailure } from "../providers/classifyProviderFailure.js";
import {
  artifactFileSizeConstraintFor,
  offlineArtifactFailureDialect,
} from "../providers/offlineArtifactFailure.js";
import {
  artifactFilePrimaryFacts,
  ArtifactResourceScope,
  assertArtifactReadActive,
  closeArtifactScope,
  projectStableArtifactFailure,
  readStableArtifact,
  type ArtifactFilePrimaryFacts,
} from "../resources/index.js";
import {
  decodeEvmBytecodeCarrier,
  EvmCarrierFailure,
} from "./EvmBytecodeCarrier.js";

const OPERATION = "inspect_evm_instructions";

const LIMITATIONS = [
  "Decoding is a linear sweep from byte 0. Trailing data such as compiler metadata is decoded as instructions too, and nothing here shows that a block is reachable.",
  "A jump is resolved only when a PUSH directly precedes it. An unresolved jump can reach any JUMPDEST, so a block without a known incoming edge is not proven dead.",
  "The opcode set is Ethereum mainnet legacy bytecode for the selected fork. L2 variants, later forks and the fork the contract actually runs under are not established.",
] as const;

export class EvmInstructionsProvider implements EvmInstructionsPort {
  readonly identity = EVM_INSTRUCTIONS_PROVIDER;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      EVM_INSTRUCTIONS_PROVIDER,
      OPERATION,
    );
  }

  async inspect(
    input: InspectEvmInstructionsInput,
    options?: ExecutionOptions,
  ) {
    let observed: { sha256: string; bytes: number } | undefined;
    try {
      return await this.#resources.run(async () => {
        const carrier = await readStableArtifact(
          input.path,
          input.max_file_bytes,
          options?.signal,
          undefined,
          this.#resources,
        );
        observed = { sha256: carrier.sha256, bytes: carrier.bytes.length };
        assertArtifactReadActive(options?.signal);
        const code = decodeEvmBytecodeCarrier(carrier.bytes, input.encoding);
        if (code[0] === 0xef && code[1] === 0x00)
          throw unsupportedTarget(
            OPERATION,
            input.path,
            "evm-eof",
            "Container marker EF00 is outside the legacy flat-bytecode profile.",
            { undecodedContent: true },
          );
        const decoded = disassembleEvmBytecode(code, input.fork);
        assertArtifactReadActive(options?.signal);
        return ok({
          artifact: { path: input.path, ...observed, encoding: input.encoding },
          bytecode: { sha256: sha256Hex(code), bytes: code.length },
          fork: input.fork,
          ...decoded,
          limitations: [...LIMITATIONS],
        });
      });
    } catch (cause) {
      const facts = artifactFilePrimaryFacts(cause);
      return err(
        projectStableArtifactFailure(
          cause,
          classifyProviderFailure(
            facts.cause,
            instructionDialect(facts, input),
          ),
          input.path,
          EVM_INSTRUCTIONS_PROVIDER.id,
          OPERATION,
          observed,
        ),
      );
    }
  }
}

const instructionDialect = (
  facts: ArtifactFilePrimaryFacts,
  input: InspectEvmInstructionsInput,
) =>
  offlineArtifactFailureDialect(facts, {
    providerId: EVM_INSTRUCTIONS_PROVIDER.id,
    operation: OPERATION,
    path: input.path,
    field: "path",
    description: "bytecode carrier",
    fallbackMessage: "EVM disassembly failed.",
    recognise: (failure) =>
      failure instanceof EvmCarrierFailure
        ? new AnalysisTargetFailureError(OPERATION, input.path, {
            kind: "malformed",
            format: "evm-bytecode",
            detail: failure.message,
          })
        : undefined,
    fileSize: artifactFileSizeConstraintFor(OPERATION, "evm-bytecode", () =>
      evmInstructionsBudgetLimit("max_file_bytes", input.max_file_bytes),
    ),
  });
