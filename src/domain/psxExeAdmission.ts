import { ParseFailureError } from "./parseFailure.js";
import { parsePsxExe, PSX_EXE_HEADER_BYTES } from "./psxExe.js";
import { err, ok, type Result } from "./result.js";

const RAM_BYTES = 0x20_0000;
const RAM_BASES = [0, 0x8000_0000, 0xa000_0000] as const;

export interface PsxExeLoad {
  readonly fileBytes: number;
  readonly text: {
    readonly address: number;
    readonly offset: number;
    readonly size: number;
  };
  readonly bss: { readonly address: number; readonly size: number };
  readonly entryPoint: number;
  readonly globalPointer: number;
  readonly stackPointer: number | null;
}

interface PsxExeLoadRejection {
  readonly reason: string;
  readonly cause?: ParseFailureError;
}

const ramOffset = (address: number, size: number): number | undefined => {
  const base = RAM_BASES.find(
    (window) => address >= window && address < window + RAM_BYTES,
  );
  if (base === undefined || address - base + size > RAM_BYTES) return undefined;
  return address - base;
};

export const admitPsxExeLoad = (
  bytes: Uint8Array,
  fileBytes: number,
): Result<PsxExeLoad, PsxExeLoadRejection> => {
  let image: ReturnType<typeof parsePsxExe>;
  try {
    image = parsePsxExe(bytes, fileBytes);
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return err({ reason: cause.message, cause });
  }
  const { metadata } = image;
  const { text, bss, stack } = metadata;
  const payload = image.entries.find(
    ({ metadata: entry }) => entry.role === "text",
  );
  if (payload === undefined || payload.length !== text.size)
    return err({
      reason:
        "PS-X EXE text must contain the full nonempty payload declared in the header",
    });
  const maximumSourceBytes =
    Math.ceil(metadata.declared_file_bytes / PSX_EXE_HEADER_BYTES) *
    PSX_EXE_HEADER_BYTES;
  if (fileBytes > maximumSourceBytes)
    return err({
      reason:
        "PS-X EXE source exceeds the declared payload and final 2048-byte sector padding",
    });
  if (stack.base !== 0 && stack.base + stack.offset > 0xffff_ffff)
    return err({
      reason: "PS-X EXE stack address exceeds the 32-bit address space",
    });
  if (
    metadata.initial_pc % 4 !== 0 ||
    text.address % 4 !== 0 ||
    metadata.initial_pc < text.address ||
    metadata.initial_pc + 4 > text.address + payload.length
  )
    return err({
      reason:
        "PS-X EXE entry must be aligned and lie inside the aligned loaded payload",
    });
  const textRamOffset = ramOffset(text.address, payload.length);
  const bssRamOffset = bss.size === 0 ? 0 : ramOffset(bss.address, bss.size);
  if (textRamOffset === undefined || bssRamOffset === undefined)
    return err({
      reason:
        "PS-X EXE load and BSS ranges must fit original PlayStation 2 MiB main RAM",
    });
  if (
    bss.size !== 0 &&
    bssRamOffset < textRamOffset + payload.length &&
    bssRamOffset + bss.size > textRamOffset
  )
    return err({
      reason: "PS-X EXE BSS overlaps the loaded payload through a RAM alias",
    });
  return ok({
    fileBytes,
    text: {
      address: text.address,
      offset: payload.offset,
      size: payload.length,
    },
    bss,
    entryPoint: metadata.initial_pc,
    globalPointer: metadata.initial_gp,
    stackPointer: metadata.initial_sp,
  });
};
