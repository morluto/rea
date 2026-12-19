import type {
  HeaderArchitecture,
  PeOnlyArchitecture,
} from "./binaryTargetTypes.js";
import {
  readPeOptionalHeaderStructure,
  type PeOptionalHeaderStructure,
} from "./peOptionalHeader.js";
import { err, ok, type Result } from "./result.js";

export type PeArchitecture =
  | Exclude<HeaderArchitecture, "hexagon">
  | PeOnlyArchitecture;

export interface PeMachine {
  readonly architecture: PeArchitecture;
  readonly nativeOsOverride: boolean;
}

const architectureForMachine = (
  machine: number,
): PeArchitecture | undefined => {
  switch (machine) {
    case 0x014c:
      return "x86";
    case 0x8664:
      return "x86_64";
    case 0x01c0:
    case 0x01c2:
    case 0x01c4:
      return "arm";
    case 0xaa64:
      return "arm64";
    case 0x01a2:
    case 0x01a3:
    case 0x01a4:
      return "sh3";
    case 0x01a6:
      return "sh4";
  }
  return undefined;
};

export const peOptionalHeaderMagic = (
  architecture: PeArchitecture,
): 0x10b | 0x20b =>
  architecture === "x86_64" || architecture === "arm64" ? 0x20b : 0x10b;

const NATIVE_OS_OVERRIDES = [0x4644, 0xadc4, 0xadc5, 0x7b79, 0x1993, 0x1992];

export const decodePeMachine = (machine: number): PeMachine | undefined => {
  const direct = architectureForMachine(machine);
  if (direct !== undefined)
    return { architecture: direct, nativeOsOverride: false };
  for (const override of NATIVE_OS_OVERRIDES) {
    const architecture = architectureForMachine(machine ^ override);
    if (architecture !== undefined)
      return { architecture, nativeOsOverride: true };
  }
  return undefined;
};

export const peSubjectArchitecture = (
  machineType: number,
  format: "pe32" | "pe32-plus",
): PeArchitecture | undefined => {
  const machine = decodePeMachine(machineType);
  if (machine === undefined || machine.nativeOsOverride) return undefined;
  const magic = format === "pe32-plus" ? 0x20b : 0x10b;
  return magic === peOptionalHeaderMagic(machine.architecture)
    ? machine.architecture
    : undefined;
};

export interface PeOptionalHeaderFacts extends PeOptionalHeaderStructure {
  readonly machine: PeMachine | null;
  readonly managed: boolean;
}

export interface PeHeaderFailure {
  readonly kind: "malformed" | "unsupported";
  readonly message: string;
}

export const readPeOptionalHeader = (
  optionalHeader: Buffer | PeOptionalHeaderStructure,
  machineType: number,
): Result<PeOptionalHeaderFacts, PeHeaderFailure> => {
  const parsed = Buffer.isBuffer(optionalHeader)
    ? readPeOptionalHeaderStructure(optionalHeader)
    : ok(optionalHeader);
  if (!parsed.ok)
    return err({ kind: parsed.error.kind, message: parsed.error.message });
  const facts = parsed.value;
  const cli = facts.dataDirectories[14];
  const managed = cli !== undefined && (cli.address !== 0 || cli.size !== 0);
  const decoded = decodePeMachine(machineType);
  const machine =
    decoded?.nativeOsOverride && !managed ? null : (decoded ?? null);
  if (
    machine !== null &&
    facts.magic !== peOptionalHeaderMagic(machine.architecture)
  )
    return err({
      kind: "malformed",
      message: "PE optional-header magic does not match its architecture",
    });
  return ok({ ...facts, machine, managed });
};
