export interface ManagedMemberInstructionFact {
  readonly opcode: string;
  readonly operand_kind: string;
  readonly operand: string | null;
}

export const isManagedMemberReferenceInstruction = (
  instruction: ManagedMemberInstructionFact,
): instruction is ManagedMemberInstructionFact & {
  readonly operand_kind: "method" | "field";
  readonly operand: string;
} =>
  instruction.opcode !== "ldtoken" &&
  instruction.operand !== null &&
  (instruction.operand_kind === "method" ||
    instruction.operand_kind === "field");

export const isManagedUserStringLoad = (opcode: string): boolean =>
  opcode === "ldstr";
