import type {
  BinaryTarget,
  XtensaAbiDeclaration,
  XtensaLiteralDeclaration,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";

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

/** Prototype policy `ReaGhidraXtensaCall0.java` applies after analysis. */
export const GHIDRA_XTENSA_CALL0_PROTOTYPE = "call0-prototype-v1";

/** Whether Ghidra admits the target and its `.xtensa.info` declares call0. */
export const isGhidraXtensaCall0Target = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "xtensa" &&
  ghidraXtensaUnsupportedReason(target) === null &&
  target.xtensa.abi?.status === "declared" &&
  target.xtensa.abi.abi === "call0";

/**
 * Commit the call0 prototype policy, so the declared ABI is part of the
 * profile and its digest. Windowed targets keep the header-selected profile.
 */
export const ghidraXtensaProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> =>
  isGhidraXtensaCall0Target(target)
    ? { xtensa_call0_prototype: GHIDRA_XTENSA_CALL0_PROTOTYPE }
    : {};

/** Prototype outcome the post-analysis script records for the bridge handshake. */
export interface GhidraXtensaCall0Report {
  readonly policy: typeof GHIDRA_XTENSA_CALL0_PROTOTYPE;
  readonly functions: number;
  readonly definitions: number;
}

/** Fail closed unless the call0 prototype ran exactly for call0 targets. */
export const ghidraXtensaCall0Failure = (
  expected: boolean,
  report: GhidraXtensaCall0Report | undefined,
): string | undefined =>
  expected === (report !== undefined)
    ? undefined
    : expected
      ? "The Ghidra session did not report the committed Xtensa call0 prototype."
      : "The Ghidra session reported an Xtensa call0 prototype that the profile did not commit.";

/**
 * Ghidra's default Xtensa prototype lists a8-a11, not a12-a15, as preserved
 * across a call; its `__call0` prototype preserves a12-a15, as the call0 ABI
 * does. The policy, then the outcome the session reports.
 */
export const ghidraXtensaCall0Limitations = (
  expected: boolean,
  report?: GhidraXtensaCall0Report,
): readonly string[] =>
  expected
    ? [
        "Call0 ABI (ABI=1 in .xtensa.info): after analysis, REA assigns Ghidra's `__call0` prototype to every function, external function and function definition. It preserves a12-a15 across a call and lets the callee change a8-a11, as call0 does; Ghidra's default Xtensa prototype does the reverse.",
        "Measured by REA: a call to an address with no function in the program, such as an ESP8266 mask-ROM routine outside the image, keeps Ghidra's default prototype, so a value kept in a12 across it is computed before the call. Derived from Ghidra's sources, not reproduced by REA: a call through an untyped function pointer does the same, and auto-analysis ran with the default prototype before REA assigned `__call0`. Check values held in a8-a15 across such calls against the disassembly.",
        ...(report === undefined
          ? []
          : [
              `Call0 prototype outcome: ${report.functions} functions and ${report.definitions} function definitions use __call0.`,
            ]),
      ]
    : [];
