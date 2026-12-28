export function firstProcedureAddress(input: unknown): string;

export function requirePseudocode(input: unknown, operation: string): string;

export function requireFunctionDossier(
  input: unknown,
  expectedAddress: string,
): Record<string, unknown>;

export interface FunctionDossierOracle {
  readonly procedure_address: string;
  readonly callee_address?: string;
  readonly caller_address?: string;
  readonly referenced_string?: string;
  readonly referenced_name?: string;
  readonly comment?: string;
  readonly require_cfg_successor?: boolean;
  readonly require_assembly?: boolean;
}

export function requireFunctionDossierOracle(
  input: unknown,
  oracle: FunctionDossierOracle,
): Record<string, unknown>;

export function requireAddressArray(
  input: unknown,
  operation: string,
): string[];
