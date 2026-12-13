export type RiscvWord =
  | number
  | "frame"
  | { readonly frame: readonly number[] };
export type RiscvAbiParameter = readonly [
  name: string,
  type: string,
  storage: string,
  words?: Readonly<Record<string, RiscvWord>>,
  literal?: string,
];
export interface RiscvAbiFunction {
  readonly caller?: string;
  readonly return: readonly [string, string];
  readonly parameters: readonly RiscvAbiParameter[];
  readonly variadic?: Readonly<Record<string, RiscvWord>>;
  readonly stripped?: {
    readonly return?: string;
    readonly parameters?: readonly string[];
  };
}
export interface RiscvAbiCallback {
  readonly caller: string;
  readonly pointer: string;
  readonly words: Readonly<Record<string, number>>;
  readonly literals: readonly string[];
}
export interface RiscvAbi {
  readonly prototype: string;
  readonly functions: Readonly<Record<string, RiscvAbiFunction>>;
  readonly callers: readonly string[];
  readonly callbacks: readonly RiscvAbiCallback[];
}
export type RiscvAbiName = "ilp32" | "ilp32f";
export const RISCV_ABIS: Readonly<Record<RiscvAbiName, RiscvAbi>>;
export interface RiscvCallSite {
  readonly caller: string | undefined;
  readonly target: string | undefined;
  readonly words: Readonly<
    Record<string, { word?: number; stack?: number } | undefined>
  >;
  /** Caller memory at the call, by offset from the caller's incoming `sp`. */
  readonly memory: ReadonlyMap<number, { word?: number; stack?: number }>;
}
/** A `jalr` call whose target an `auipc` computes, through any `addi`. */
export interface RiscvFarCall {
  readonly caller: string | undefined;
  readonly auipc: string;
  readonly jalr: string;
  readonly target: string;
  /** Instructions from the `auipc` to the `jalr`, counting both. */
  readonly window: number;
  /** A branch or jump reaches one of them after the `auipc`. */
  readonly entered: boolean;
  readonly fallthrough?: string;
}
/** What the repair's proof sees at each unrelaxed call, and its outcome. */
export const RISCV_FAR_CALLERS: Readonly<
  Record<
    string,
    {
      readonly window: number;
      readonly entered: boolean;
      readonly terminal: boolean;
    }
  >
>;
export function riscvStorageLocations(storage: string): readonly string[];
export function assertRiscvAbiTableConsistent(name: RiscvAbiName): void;
export function parseRiscvCallSites(listing: string): readonly RiscvCallSite[];
export function parseRiscvFarCalls(listing: string): readonly RiscvFarCall[];
/** Runs a host command; the verifier passes its supervised owner. */
export type RiscvCommandRunner = (
  command: string,
  args: readonly string[],
  options: object,
) => Promise<{ stdout: string; stderr: string }>;
export function inspectRiscvCallSites(
  path: string,
  callers: readonly string[],
  run?: RiscvCommandRunner,
): Promise<{
  command: string;
  version: string | undefined;
  calls: readonly RiscvCallSite[];
}>;
export function inspectRiscvFarCalls(
  path: string,
  run?: RiscvCommandRunner,
): Promise<{
  command: string;
  version: string | undefined;
  calls: readonly RiscvFarCall[];
}>;
export function assertRiscvFarCall(observation: {
  readonly call: RiscvFarCall;
  readonly terminal: boolean;
  readonly callee: { readonly name: string; readonly address: string };
  readonly instruction: {
    readonly address: string;
    readonly status: string;
    readonly flow: {
      readonly kind: string;
      readonly computed: boolean;
      readonly conditional: boolean;
      readonly classification_evidence?: readonly {
        readonly source: string;
        readonly value: string;
      }[];
    };
    readonly references: readonly {
      readonly target_address: string;
      readonly call: boolean;
    }[];
  };
  readonly dossier: {
    readonly pseudocode: string;
    readonly callees: readonly { readonly address: string }[];
    readonly basic_blocks: readonly {
      readonly start: string;
      readonly end: string;
      readonly successors: readonly string[];
    }[];
    readonly limitations: readonly string[];
  };
}): void;
export function assertRiscvCallSites(
  name: RiscvAbiName,
  calls: readonly RiscvCallSite[],
): void;
export function assertRiscvStorage(
  name: RiscvAbiName,
  boundaries: Record<string, unknown>,
  options?: { readonly stripped?: boolean },
): void;
export function assertRiscvCaller(
  name: RiscvAbiName,
  caller: string,
  pseudocode: string,
  addresses: Readonly<Record<string, string>>,
  options?: { readonly stripped?: boolean },
): void;
