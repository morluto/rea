import type { VerifierCommands } from "../../../scripts/lib/verify-commands.mjs";

export const XTENSA_FIXTURE_TEXT: Buffer;
export const XTENSA_FIXTURE_SYMBOLS: Record<
  "rea_xtensa_literal" | "rea_xtensa_entry" | "rea_xtensa_leaf",
  { address: number; size: number; type: "OBJECT" | "FUNC" }
>;
export const XTENSA_FIXTURE_INSTRUCTIONS: Record<
  "entry" | "l32r" | "call8" | "retw",
  number
>;
export const XTENSA_FIXTURE_LITERAL: number;
export const XTENSA_FIXTURE_ADDEND: number;
export const XTENSA_C_FIXTURE_VALUES: {
  global: string;
  factor: number;
  constant: number;
};
export const XTENSA_CALL0_FIXTURE_TEXT: Buffer;
export const XTENSA_CALL0_FIXTURE_SYMBOLS: Record<
  | "rea_xtensa_call0_literal"
  | "rea_xtensa_call0_entry"
  | "rea_xtensa_call0_leaf"
  | "rea_xtensa_call0_rom_address"
  | "rea_xtensa_call0_rom_caller",
  { address: number; size: number; type: "OBJECT" | "FUNC" }
>;
export const XTENSA_CALL0_FIXTURE_INSTRUCTIONS: Record<
  "l32r" | "call0" | "ret" | "callx0",
  number
>;
export const XTENSA_CALL0_FIXTURE_VALUES: {
  literal: number;
  addend: number;
  kept: number;
  rom: number;
};
export const XTENSA_LOOP_FIXTURE_TEXT: Buffer;
export const XTENSA_LOOP_FIXTURE_SYMBOLS: Record<
  | "rea_xtensa_clear"
  | "rea_xtensa_moved_start"
  | "rea_xtensa_absolute"
  | "rea_xtensa_find_end",
  { address: number; size: number; type: "FUNC" }
>;
export const XTENSA_LOOP_FIXTURE_LEFT_ALONE: Record<
  "rea_xtensa_moved_start" | "rea_xtensa_absolute",
  number
>;
export const XTENSA_LOOP_FIXTURE_INSTRUCTIONS: Record<
  "loop" | "body" | "last" | "searchBody" | "searchLast" | "searchExit",
  number
>;
export const XTENSA_CONVERT_FIXTURE_TEXT: Buffer;
export const XTENSA_CONVERT_BIG_ENDIAN_FIXTURE_TEXT: Buffer;
export const XTENSA_CONVERT_FIXTURE_SYMBOLS: Record<
  string,
  { address: number; size: number; type: "FUNC" }
>;
export const XTENSA_CALL0_C_FIXTURE_VALUES: {
  mask: number;
  factor: number;
  constant: number;
};
export function xtensaFixtureBytes(): Buffer;
export function xtensaCall0FixtureBytes(): Buffer;
export function mutateXtensaFixture(
  bytes: Buffer,
  change: { renameInfoSection?: true; abi?: string; literals?: string },
): Buffer;
export function writeXtensaFixture(
  directory: string,
): Promise<{ path: string; bytes: Buffer; sha256: string }>;
export function writeXtensaCall0Fixture(
  directory: string,
): Promise<{ path: string; bytes: Buffer; sha256: string }>;
export function writeXtensaLoopFixture(
  directory: string,
): Promise<{ path: string; bytes: Buffer; sha256: string }>;
export function writeXtensaConvertFixture(
  directory: string,
): Promise<{ path: string; bytes: Buffer; sha256: string }>;
export function writeXtensaConvertBigEndianFixture(
  directory: string,
): Promise<{ path: string; bytes: Buffer; sha256: string }>;
export function buildXtensaCFixture(
  directory: string,
  compiler: string,
  commands: Pick<VerifierCommands, "exec">,
): Promise<{
  path: string;
  bytes: Buffer;
  sha256: string;
  toolchain: {
    compiler: { command: string; version: string };
    arguments: string[];
  };
  source_sha256: string;
}>;
export function buildXtensaCall0CFixture(
  directory: string,
  compiler: string,
  commands: Pick<VerifierCommands, "exec">,
  flags: readonly string[],
  output: string,
): ReturnType<typeof buildXtensaCFixture>;
