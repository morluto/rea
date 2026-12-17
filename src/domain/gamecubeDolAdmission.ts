import { parseDolHeader, type DolHeader } from "./gamecubeDol.js";
import { parseRawBinaryEntryPoint } from "./rawBinary.js";
import { err, ok, type Result } from "./result.js";

export const GAMECUBE_DOL_ARCHITECTURE = "powerpc";

export interface GamecubeDolAdmission {
  readonly architecture: typeof GAMECUBE_DOL_ARCHITECTURE;
  readonly entryPoint: string;
  readonly entryPointSource: "dol-header";
  readonly header: DolHeader;
}

export interface GamecubeDolAdmissionRejection {
  readonly reason: string;
  readonly constraint: "load_selection_rejected" | "file_format_rejected";
}

export const admitGamecubeDol = (input: {
  readonly bytes: Uint8Array;
  readonly fileSize?: number;
  readonly entryPoint?: unknown;
}): Result<GamecubeDolAdmission, GamecubeDolAdmissionRejection> => {
  const parsed = parseDolHeader(
    input.bytes,
    input.fileSize ?? input.bytes.length,
  );
  if (!parsed.ok)
    return err({
      reason: `gamecube-dol header rejected: ${parsed.error}`,
      constraint: "file_format_rejected",
    });
  const header = parsed.value;
  const entryPoint = `0x${header.entryPoint.toString(16)}`;
  if (input.entryPoint !== undefined) {
    if (typeof input.entryPoint !== "string")
      return err({
        reason:
          "gamecube-dol entry_point must be a hexadecimal address of the form 0x…",
        constraint: "load_selection_rejected",
      });
    const requested = parseRawBinaryEntryPoint(input.entryPoint);
    if (!requested.ok)
      return err({
        reason: requested.error,
        constraint: "load_selection_rejected",
      });
    if (requested.value.value !== BigInt(header.entryPoint))
      return err({
        reason: `gamecube-dol entry_point ${requested.value.canonical} conflicts with the DOL header entry ${entryPoint}`,
        constraint: "load_selection_rejected",
      });
  }
  return ok({
    architecture: GAMECUBE_DOL_ARCHITECTURE,
    entryPoint,
    entryPointSource: "dol-header",
    header,
  });
};
