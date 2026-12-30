import { z } from "zod";

import { byteToHex } from "../../kernel/byteToHex.js";
import { knownCoverageStatusSchema } from "../coverage.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { absoluteLocalPathStringSchema } from "../localPath.js";
import {
  parameterBudgetLimitFor,
  parameterBudgetSchema,
  type ParameterBudget,
} from "../parameterBudget.js";
import { EVM_FORKS, evmOpcode } from "./evmOpcodes.js";

const BUDGETS = {
  max_file_bytes: {
    minimum: 1,
    maximum: Number.MAX_SAFE_INTEGER,
    default_value: 256 * 1024,
    unit: "bytes",
  },
} as const satisfies Record<string, ParameterBudget>;

export const evmInstructionsBudgetLimit = parameterBudgetLimitFor(BUDGETS);

const forkSchema = z.enum([...EVM_FORKS, "unknown"]);

export const inspectEvmInstructionsInputSchema = z.strictObject({
  path: absoluteLocalPathStringSchema.describe(
    "Absolute path to caller-selected local bytecode carrier",
  ),
  encoding: z
    .enum(["raw", "hex"])
    .describe(
      "Raw bytes or UTF-8 hex with optional 0x prefix and outer ASCII whitespace",
    ),
  fork: forkSchema.describe(
    "Ethereum mainnet opcode set to decode with. Use unknown when the fork is not established; opcodes that differ between these forks are then marked fork_dependent.",
  ),
  max_file_bytes: parameterBudgetSchema(BUDGETS.max_file_bytes).describe(
    "Maximum bytecode carrier bytes to read (default 256 KiB). Decoded output is much larger than the carrier.",
  ),
});
export type InspectEvmInstructionsInput = z.output<
  typeof inspectEvmInstructionsInputSchema
>;

const count = z.int().nonnegative();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);

const instructionSchema = z.strictObject({
  pc: count,
  opcode: z.string().regex(/^0x[0-9a-f]{2}$/),
  mnemonic: z.string().nullable(),
  status: z.enum(["defined", "undefined", "fork_dependent"]),
  introduced_in: z.enum(EVM_FORKS).optional(),
  immediate: z
    .strictObject({
      start: count,
      end: count,
      hex: z.string().regex(/^(?:[0-9a-f]{2})*$/),
      missing_bytes: count,
    })
    .optional(),
});
export type EvmInstruction = z.output<typeof instructionSchema>;

const blockSchema = z.strictObject({
  start_pc: count,
  end_pc: count,
  instruction_count: z.int().positive(),
  exit: z.enum([
    "stop",
    "return",
    "revert",
    "invalid",
    "selfdestruct",
    "undefined_opcode",
    "jump",
    "jumpi",
    "fallthrough",
    "end_of_code",
  ]),
  fallthrough_pc: count.nullable(),
  jump: z
    .strictObject({
      status: z.enum(["direct", "invalid_target", "unresolved"]),
      target_pc: count.nullable(),
    })
    .nullable(),
});
export type EvmBlock = z.output<typeof blockSchema>;

export const evmInstructionsSchema = z.strictObject({
  artifact: z.strictObject({
    path: z.string().min(1),
    sha256,
    bytes: count,
    encoding: z.enum(["raw", "hex"]),
  }),
  bytecode: z.strictObject({ sha256, bytes: count }),
  fork: forkSchema,
  counts: z.strictObject({
    instructions: count,
    blocks: count,
    undefined_opcodes: count,
    fork_dependent_opcodes: count,
    direct_jumps: count,
    invalid_target_jumps: count,
    unresolved_jumps: count,
  }),
  graph_coverage: knownCoverageStatusSchema,
  instructions: z.array(instructionSchema),
  blocks: z.array(blockSchema),
  limitations: z.array(z.string()),
});
export type EvmInstructionsReport = z.output<typeof evmInstructionsSchema>;

const JUMPDEST = "0x5b";
const PUSH0 = 0x5f;
const PUSH32 = 0x7f;

const EXITS: ReadonlyMap<string, EvmBlock["exit"]> = new Map([
  ["STOP", "stop"],
  ["RETURN", "return"],
  ["REVERT", "revert"],
  ["INVALID", "invalid"],
  ["SELFDESTRUCT", "selfdestruct"],
  ["JUMP", "jump"],
  ["JUMPI", "jumpi"],
]);

const decodeInstructions = (
  code: Uint8Array,
  fork: InspectEvmInstructionsInput["fork"],
): EvmInstruction[] => {
  const instructions: EvmInstruction[] = [];
  for (let pc = 0; pc < code.length;) {
    const byte = code[pc]!;
    const width = byte > PUSH0 && byte <= PUSH32 ? byte - PUSH0 : 0;
    const start = pc + 1;
    const end = Math.min(start + width, code.length);
    instructions.push({
      pc,
      opcode: `0x${byteToHex(byte)}`,
      ...evmOpcode(byte, fork),
      ...(width === 0
        ? {}
        : {
            immediate: {
              start,
              end,
              hex: Buffer.from(code.subarray(start, end)).toString("hex"),
              missing_bytes: start + width - end,
            },
          }),
    });
    pc = start + width;
  }
  return instructions;
};

const pushedTarget = (previous: EvmInstruction | undefined) => {
  if (previous?.mnemonic === "PUSH0") return 0n;
  return previous?.immediate === undefined
    ? undefined
    : BigInt(`0x${previous.immediate.hex}`);
};

const resolveJump = (
  previous: EvmInstruction | undefined,
  jumpDestinations: ReadonlySet<number>,
): NonNullable<EvmBlock["jump"]> => {
  const target = pushedTarget(previous);
  if (target === undefined) return { status: "unresolved", target_pc: null };
  const target_pc =
    target <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(target) : null;
  return {
    status:
      target_pc !== null && jumpDestinations.has(target_pc)
        ? "direct"
        : "invalid_target",
    target_pc,
  };
};

const buildBlocks = (
  instructions: readonly EvmInstruction[],
  codeBytes: number,
): EvmBlock[] => {
  const jumpDestinations = new Set(
    instructions
      .filter(({ opcode }) => opcode === JUMPDEST)
      .map(({ pc }) => pc),
  );
  const blocks: EvmBlock[] = [];
  let first = 0;
  for (const [index, instruction] of instructions.entries()) {
    const next = instructions[index + 1];
    const explicit =
      instruction.status === "undefined"
        ? "undefined_opcode"
        : EXITS.get(instruction.mnemonic ?? "");
    if (
      explicit === undefined &&
      next !== undefined &&
      !jumpDestinations.has(next.pc)
    )
      continue;
    const exit =
      explicit ?? (next === undefined ? "end_of_code" : "fallthrough");
    blocks.push({
      start_pc: instructions[first]!.pc,
      end_pc: next?.pc ?? codeBytes,
      instruction_count: index - first + 1,
      exit,
      fallthrough_pc:
        exit === "fallthrough" || exit === "jumpi" ? (next?.pc ?? null) : null,
      jump:
        exit === "jump" || exit === "jumpi"
          ? resolveJump(
              index > first ? instructions[index - 1] : undefined,
              jumpDestinations,
            )
          : null,
    });
    first = index + 1;
  }
  return blocks;
};

export const disassembleEvmBytecode = (
  code: Uint8Array,
  fork: InspectEvmInstructionsInput["fork"],
): Pick<
  EvmInstructionsReport,
  "counts" | "graph_coverage" | "instructions" | "blocks"
> => {
  const instructions = decodeInstructions(code, fork);
  const blocks = buildBlocks(instructions, code.length);
  const opcodes = { defined: 0, undefined: 0, fork_dependent: 0 };
  for (const { status } of instructions) opcodes[status] += 1;
  const jumps = { direct: 0, invalid_target: 0, unresolved: 0 };
  for (const { jump } of blocks) if (jump !== null) jumps[jump.status] += 1;
  const counts = {
    instructions: instructions.length,
    blocks: blocks.length,
    undefined_opcodes: opcodes.undefined,
    fork_dependent_opcodes: opcodes.fork_dependent,
    direct_jumps: jumps.direct,
    invalid_target_jumps: jumps.invalid_target,
    unresolved_jumps: jumps.unresolved,
  };
  const forkUncertain =
    fork === "unknown" &&
    counts.undefined_opcodes + counts.fork_dependent_opcodes > 0;
  return {
    counts,
    graph_coverage: knownCoverage(
      counts.unresolved_jumps === 0 && !forkUncertain,
    ),
    instructions,
    blocks,
  };
};
