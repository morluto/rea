import { z } from "zod";

import type {
  BinaryTarget,
  XtensaAbiDeclaration,
  XtensaLiteralDeclaration,
} from "../domain/binaryTargetTypes.js";
import type { JsonValue } from "../domain/jsonValue.js";

const ADMITTED =
  "REA opens an Xtensa ELF in Ghidra only when its .xtensa.info section declares PC-relative literals (USE_ABSOLUTE_LITERALS=0) and the windowed (ABI=0) or call0 (ABI=1) ABI. No setting changes this check.";

const refusal = (reason: string): string => `${reason} ${ADMITTED}`;

const NO_SECTION =
  "This Xtensa ELF has no .xtensa.info section, so it does not declare its literal addressing or ABI. GNU as writes this section and GNU ld keeps it in the linked file; another toolchain or a later edit can leave it out. REA does not assume PC-relative literals without it.";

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

export const ghidraXtensaUnsupportedReason = (
  target: BinaryTarget,
): string | null =>
  target.kind !== "executable" || target.architecture !== "xtensa"
    ? null
    : (literalsUnsupportedReason(target.xtensa.literals) ??
      abiUnsupportedReason(target.xtensa.abi));

export const GHIDRA_XTENSA_CALL0_PROTOTYPE = "call0-prototype-v1";

export const isGhidraXtensaCall0Target = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "xtensa" &&
  ghidraXtensaUnsupportedReason(target) === null &&
  target.xtensa.abi?.status === "declared" &&
  target.xtensa.abi.abi === "call0";

export const GHIDRA_XTENSA_LOOPS = "loop-back-v1";

export const isGhidraXtensaTarget = (target: BinaryTarget): boolean =>
  target.kind === "executable" &&
  target.architecture === "xtensa" &&
  ghidraXtensaUnsupportedReason(target) === null;

export const GHIDRA_XTENSA_RULES = "convert-v1";

export const ghidraXtensaRuleParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> =>
  isGhidraXtensaTarget(target)
    ? { xtensa_instruction_rules: GHIDRA_XTENSA_RULES }
    : {};

export const ghidraXtensaLanguageUnsupportedReason = (
  target: BinaryTarget,
  languageId: string | undefined,
): string | null =>
  !isGhidraXtensaTarget(target) ||
  languageId === undefined ||
  languageId.startsWith("Xtensa:")
    ? null
    : `REA_GHIDRA_LANGUAGE_ID selects ${languageId}, but this file is an Xtensa ELF and REA prepares its code with Ghidra's Xtensa language. Unset REA_GHIDRA_LANGUAGE_ID to use the language that the file declares.`;

export const ghidraXtensaProfileParameters = (
  target: BinaryTarget,
): Readonly<Record<string, JsonValue>> => ({
  ...(isGhidraXtensaTarget(target)
    ? { xtensa_hardware_loops: GHIDRA_XTENSA_LOOPS }
    : {}),
  ...ghidraXtensaRuleParameters(target),
  ...(isGhidraXtensaCall0Target(target)
    ? { xtensa_calling_convention: GHIDRA_XTENSA_CALL0_PROTOTYPE }
    : {}),
});

export interface GhidraXtensaLoopReport {
  readonly policy: typeof GHIDRA_XTENSA_LOOPS;
  readonly loops: number;
  readonly repeating: number;
}

export const ghidraXtensaLoopFailure = (
  expected: boolean,
  report: GhidraXtensaLoopReport | undefined,
): string | undefined =>
  expected === (report !== undefined)
    ? undefined
    : expected
      ? `The Ghidra session did not report the committed Xtensa loop policy ${GHIDRA_XTENSA_LOOPS}.`
      : "The Ghidra session reported an Xtensa loop policy that the profile did not commit.";

const GHIDRA_XTENSA_CORRECTED_RULES = [
  "ceil.s",
  "floor.s",
  "nsa",
  "round.s",
  "trunc.s",
  "utrunc.s",
] as const;

const correctedRules = z.array(z.enum(GHIDRA_XTENSA_CORRECTED_RULES));

export const ghidraXtensaRuleReportSchema = z
  .strictObject({
    policy: z.literal(GHIDRA_XTENSA_RULES),
    corrected: correctedRules,
    unrecognized: correctedRules,
  })
  .refine(
    ({ corrected, unrecognized }) =>
      [...corrected, ...unrecognized].toSorted().join() ===
      GHIDRA_XTENSA_CORRECTED_RULES.join(),
  );

export type GhidraXtensaRuleReport = Readonly<
  z.output<typeof ghidraXtensaRuleReportSchema>
>;

export const ghidraXtensaRuleFailure = (
  expected: boolean,
  report: GhidraXtensaRuleReport | undefined,
): string | undefined =>
  expected === (report !== undefined)
    ? undefined
    : expected
      ? `The Ghidra session did not report the committed Xtensa instruction rules ${GHIDRA_XTENSA_RULES}.`
      : "The Ghidra session reported Xtensa instruction rules that the profile did not commit.";

export const ghidraXtensaLoopLimitations = (
  report: GhidraXtensaLoopReport | undefined,
): readonly string[] =>
  report === undefined || report.loops === 0
    ? []
    : [
        `Xtensa code repeats short stretches with the loop, loopgtz and loopnez instructions. Ghidra 12.2 shows such a stretch without the repeat. After analysis, REA connected the end of ${report.repeating} of ${report.loops} loops to their start.${report.repeating === report.loops ? "" : " It leaves out loops that change their own bounds or end in an instruction that would break the connection. A result for a function with one of those says so."} Pseudocode for a connected loop can test bit 4 of a processor-state value beside the counter. That bit marks exception mode and is 0 in ordinary code.`,
      ];

export interface GhidraXtensaCall0Report {
  readonly policy: typeof GHIDRA_XTENSA_CALL0_PROTOTYPE;
  readonly functions: number;
  readonly definitions: number;
}

export const ghidraXtensaCall0Failure = (
  expected: boolean,
  report: GhidraXtensaCall0Report | undefined,
): string | undefined =>
  expected === (report !== undefined)
    ? undefined
    : expected
      ? `The Ghidra session did not report the committed Xtensa calling-convention policy ${GHIDRA_XTENSA_CALL0_PROTOTYPE}.`
      : "The Ghidra session reported an Xtensa calling-convention policy that the profile did not commit.";

export const ghidraXtensaCall0Limitations = (
  expected: boolean,
  report?: GhidraXtensaCall0Report,
): readonly string[] =>
  expected
    ? [
        "Call0 ABI (ABI=1 in .xtensa.info): after auto-analysis on the initial import, REA assigns Ghidra's __call0 prototype to every function, including external functions (thunks follow their targets), and to every function definition, based on the file's declaration. New callback definitions without an explicit convention inherit this policy. Checkpoint restoration preserves recorded conventions and caller edits. With __call0, Ghidra assumes that a12-a15 keep their values across a call and that a8-a11 may change, as call0 specifies. Ghidra's default Xtensa prototype assumes that a8-a11 keep theirs and does not assume it for a12-a15.",
        "Some calls still use Ghidra's default prototype. Measured by REA: a call to an address where the program has no function, such as an ESP8266 mask-ROM routine outside the image; in REA's fixture the value kept in a12 was correct, but the pseudocode copied it to a variable before the call. Derived from Ghidra's sources, not reproduced by REA: a call through an untyped function pointer also uses the default prototype; at these calls, pseudocode can reuse a value in a8-a11 that the callee changed; and parameters and stack frames that auto-analysis inferred before REA assigned __call0 can reflect the default prototype. Check values held in a8-a15 across such calls, and inferred parameters, against the disassembly.",
        ...(report === undefined
          ? []
          : [
              `Call0 prototype outcome: REA assigned __call0 to ${report.functions} functions (external functions included; thunks follow their targets) and ${report.definitions} function definitions.`,
            ]),
      ]
    : [];

export const ghidraXtensaExistingProjectLimitations = (
  target: BinaryTarget,
): readonly string[] =>
  isGhidraXtensaCall0Target(target)
    ? [
        "Call0 ABI (ABI=1 in .xtensa.info): this session reads an existing Ghidra project (REA_GHIDRA_PROJECT_PATH) read-only, so REA did not assign Ghidra's __call0 prototype and has not checked each function's prototype. Ghidra's default Xtensa prototype assumes that a8-a11 keep their values across a call and does not assume it for a12-a15, while call0 keeps a12-a15 and lets the callee change a8-a11. Check values held in a8-a15 across a call against the disassembly, or unset REA_GHIDRA_PROJECT_PATH to analyze a fresh import, where REA assigns __call0.",
      ]
    : [];
