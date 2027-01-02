export const EVM_FORKS = [
  "paris",
  "shanghai",
  "cancun",
  "prague",
  "osaka",
] as const;
export type EvmFork = (typeof EVM_FORKS)[number];

const numbered = (base: number, prefix: string, first: number, last: number) =>
  Array.from(
    { length: last - first + 1 },
    (_, index) => [base + index, `${prefix}${String(first + index)}`] as const,
  );

const named = (base: number, names: string) =>
  names.split(" ").map((name, index) => [base + index, name] as const);

const MNEMONICS: ReadonlyMap<number, string> = new Map([
  ...named(
    0x00,
    "STOP ADD MUL SUB DIV SDIV MOD SMOD ADDMOD MULMOD EXP SIGNEXTEND",
  ),
  ...named(0x10, "LT GT SLT SGT EQ ISZERO AND OR XOR NOT BYTE SHL SHR SAR CLZ"),
  ...named(0x20, "KECCAK256"),
  ...named(
    0x30,
    "ADDRESS BALANCE ORIGIN CALLER CALLVALUE CALLDATALOAD CALLDATASIZE CALLDATACOPY CODESIZE CODECOPY GASPRICE EXTCODESIZE EXTCODECOPY RETURNDATASIZE RETURNDATACOPY EXTCODEHASH",
  ),
  ...named(
    0x40,
    "BLOCKHASH COINBASE TIMESTAMP NUMBER PREVRANDAO GASLIMIT CHAINID SELFBALANCE BASEFEE BLOBHASH BLOBBASEFEE",
  ),
  ...named(
    0x50,
    "POP MLOAD MSTORE MSTORE8 SLOAD SSTORE JUMP JUMPI PC MSIZE GAS JUMPDEST TLOAD TSTORE MCOPY PUSH0",
  ),
  ...numbered(0x60, "PUSH", 1, 32),
  ...numbered(0x80, "DUP", 1, 16),
  ...numbered(0x90, "SWAP", 1, 16),
  ...numbered(0xa0, "LOG", 0, 4),
  ...named(0xf0, "CREATE CALL CALLCODE RETURN DELEGATECALL CREATE2"),
  ...named(0xfa, "STATICCALL"),
  ...named(0xfd, "REVERT INVALID SELFDESTRUCT"),
]);

const INTRODUCED_AFTER_PARIS: ReadonlyMap<
  number,
  Exclude<EvmFork, "paris">
> = new Map([
  [0x1e, "osaka"],
  [0x49, "cancun"],
  [0x4a, "cancun"],
  [0x5c, "cancun"],
  [0x5d, "cancun"],
  [0x5e, "cancun"],
  [0x5f, "shanghai"],
]);

export const evmOpcode = (opcode: number, fork: EvmFork | "unknown") => {
  const mnemonic = MNEMONICS.get(opcode) ?? null;
  const introducedIn = INTRODUCED_AFTER_PARIS.get(opcode);
  if (mnemonic === null) return { mnemonic, status: "undefined" as const };
  if (introducedIn === undefined)
    return { mnemonic, status: "defined" as const };
  if (fork === "unknown")
    return {
      mnemonic,
      status: "fork_dependent" as const,
      introduced_in: introducedIn,
    };
  return EVM_FORKS.indexOf(fork) >= EVM_FORKS.indexOf(introducedIn)
    ? { mnemonic, status: "defined" as const }
    : {
        mnemonic,
        status: "undefined" as const,
        introduced_in: introducedIn,
      };
};
