import type {
  BinaryTarget,
  XtensaAbiDeclaration,
  XtensaLiteralDeclaration,
} from "../domain/binaryTargetTypes.js";

/** Ends every refusal, so agents know which declarations open an image and that no setting changes it. */
const ADMITTED =
  "REA opens an Xtensa ELF in Ghidra only when its .xtensa.info section declares PC-relative literals (USE_ABSOLUTE_LITERALS=0) and the windowed (ABI=0) or call0 (ABI=1) ABI. No setting changes this check.";

const refusal = (reason: string): string => `${reason} ${ADMITTED}`;

const NO_SECTION =
  "This Xtensa ELF has no .xtensa.info section, so it does not declare its literal addressing or ABI. GNU as writes this section and GNU ld keeps it in the linked file; another toolchain or a later edit can leave it out. REA does not assume PC-relative literals without it.";

/**
 * Ghidra's `xtensaMain.sinc` computes every L32R address from the
 * instruction's own address (`srel_oex_sh2`) and never reads `LITBASE`.
 */
const literalsUnsupportedReason = (
  literals: XtensaLiteralDeclaration | undefined,
): string | null => {
  if (literals === undefined)
    return refusal(
      "REA did not inspect this Xtensa ELF's .xtensa.info declarations, so its literal addressing is unknown.",
    );
  switch (literals.status) {
    case "declared":
      return literals.literals === "pc-relative"
        ? null
        : refusal(
            "This Xtensa ELF declares USE_ABSOLUTE_LITERALS=1 in .xtensa.info: it was built to load L32R literals relative to the LITBASE register. Ghidra's Xtensa language computes every L32R address from the instruction's own address and never reads LITBASE (checked in Ghidra 12.2), so those literal values and the references derived from them would be wrong.",
          );
    case "unrecognized":
      return refusal(
        `This Xtensa ELF declares USE_ABSOLUTE_LITERALS=${literals.value} in .xtensa.info. REA recognizes only 0 and 1, so it cannot tell how the L32R literals are addressed.`,
      );
    case "absent":
      return refusal(NO_SECTION);
    case "unavailable":
      return refusal(
        `REA could not read this Xtensa ELF's .xtensa.info declarations: ${literals.reason} Its literal addressing remains unknown.`,
      );
  }
};

const abiUnsupportedReason = (
  abi: XtensaAbiDeclaration | undefined,
): string | null => {
  if (abi === undefined)
    return refusal(
      "REA did not inspect this Xtensa ELF's .xtensa.info declarations, so its ABI is unknown.",
    );
  switch (abi.status) {
    case "declared":
      return null;
    case "unrecognized":
      return refusal(
        `This Xtensa ELF declares ABI=${abi.value} in .xtensa.info. REA recognizes only 0 (windowed) and 1 (call0), so it cannot tell which calling convention the code uses.`,
      );
    case "absent":
      return refusal(NO_SECTION);
    case "unavailable":
      return refusal(
        `REA could not read this Xtensa ELF's .xtensa.info declarations: ${abi.reason} Its ABI remains unknown.`,
      );
  }
};

/**
 * Admit what Ghidra's generic Xtensa language decodes as declared: PC-relative
 * L32R literals, checked first, under either ABI.
 */
export const ghidraXtensaUnsupportedReason = (
  target: BinaryTarget,
): string | null =>
  target.kind !== "executable" || target.architecture !== "xtensa"
    ? null
    : (literalsUnsupportedReason(target.xtensa.literals) ??
      abiUnsupportedReason(target.xtensa.abi));

/**
 * Ghidra's default Xtensa prototype lists a8-a11, not a12-a15, as preserved
 * across a call; the call0 ABI preserves a12-a15 and not a8-a11.
 */
export const ghidraXtensaLimitations = (
  target: BinaryTarget,
): readonly string[] =>
  target.kind === "executable" &&
  target.architecture === "xtensa" &&
  target.xtensa.abi?.status === "declared" &&
  target.xtensa.abi.abi === "call0"
    ? [
        "Call0 ABI (ABI=1 in .xtensa.info): instructions decode the same as in windowed code, but Ghidra's default Xtensa calling convention does not match call0. It assumes that a8-a11 keep their values across a call, which call0 does not guarantee, and it does not assume that a12-a15 keep theirs, which call0 does guarantee. REA has not verified data flow across calls in call0 code; check values that cross a call against the disassembly.",
      ]
    : [];
