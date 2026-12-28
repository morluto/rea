import type {
  XtensaAbiDeclaration,
  XtensaInfoDeclarations,
  XtensaInfoUndeclared,
  XtensaLiteralDeclaration,
} from "./binaryTargetTypes.js";
import {
  ELF_NOTE_HEADER_BYTES,
  elfNoteAlignment,
  isElfNotePadding,
  readElfNoteFrame,
} from "./native/elfNoteLayout.js";

export const XTENSA_INFO_MAX_BYTES = 4096;

const XTINFO_NAME = Buffer.from("Xtensa_Info\0", "latin1");
const XTINFO_TYPE = 1;
const DECLARED_INTEGER = /^-?\d{1,10}$/u;

const ABI_VALUES = new Map<string, XtensaAbiDeclaration>([
  ["0", { status: "declared", abi: "windowed" }],
  ["1", { status: "declared", abi: "call0" }],
]);

const LITERAL_VALUES = new Map<string, XtensaLiteralDeclaration>([
  ["0", { status: "declared", literals: "pc-relative" }],
  ["1", { status: "declared", literals: "absolute" }],
]);

const unavailable = (reason: string): XtensaInfoUndeclared => ({
  status: "unavailable",
  reason,
});

export const undeclaredXtensaInfo = (
  outcome: XtensaInfoUndeclared,
): XtensaInfoDeclarations => ({ abi: outcome, literals: outcome });

const declaration = <Declared>(
  lines: readonly string[],
  key: string,
  values: ReadonlyMap<string, Declared>,
): Declared | XtensaInfoUndeclared => {
  const [value, ...repeated] = lines
    .filter((line) => line.startsWith(`${key}=`))
    .map((line) => line.slice(key.length + 1));
  if (value === undefined)
    return unavailable(`The Xtensa_Info note does not declare ${key}.`);
  if (repeated.length > 0)
    return unavailable(`The Xtensa_Info note declares ${key} more than once.`);
  const declared = values.get(value);
  if (declared !== undefined) return declared;
  return DECLARED_INTEGER.test(value)
    ? { status: "unrecognized", value }
    : unavailable(`The Xtensa_Info note declares a malformed ${key} value.`);
};

export const parseXtensaInfo = (
  contents: Buffer,
  littleEndian: boolean,
  declaredAlignment: bigint,
): XtensaInfoDeclarations => {
  const alignment = elfNoteAlignment(declaredAlignment);
  let descriptor: Buffer | undefined;
  let at = 0;
  while (at + ELF_NOTE_HEADER_BYTES <= contents.length) {
    const nameStart = at + ELF_NOTE_HEADER_BYTES;
    const frame = readElfNoteFrame(
      contents.subarray(at, nameStart),
      littleEndian,
      alignment,
      contents.length - at,
    );
    if (!frame.ok)
      return undeclaredXtensaInfo(
        unavailable(`.xtensa.info is malformed: ${frame.error.message}`),
      );
    const { namesz, descsz, type, framing, next } = frame.value;
    if (framing !== "complete")
      return undeclaredXtensaInfo(
        unavailable(
          ".xtensa.info is malformed: ELF note entry exceeds its table.",
        ),
      );
    const name = contents.subarray(nameStart, nameStart + namesz);
    if (type === XTINFO_TYPE && name.equals(XTINFO_NAME)) {
      if (descriptor !== undefined)
        return undeclaredXtensaInfo(
          unavailable(".xtensa.info holds more than one Xtensa_Info note."),
        );
      const start = at + frame.value.descriptor;
      descriptor = contents.subarray(start, start + descsz);
    }
    at += next;
  }
  if (at < contents.length && !isElfNotePadding(contents.subarray(at)))
    return undeclaredXtensaInfo(
      unavailable(".xtensa.info has trailing non-zero bytes."),
    );
  if (descriptor === undefined)
    return undeclaredXtensaInfo(
      unavailable(".xtensa.info holds no Xtensa_Info note."),
    );
  const end = descriptor.indexOf(0);
  if (end < 0)
    return undeclaredXtensaInfo(
      unavailable("The Xtensa_Info note's text has no terminating NUL."),
    );
  if (!descriptor.subarray(end).every((byte) => byte === 0))
    return undeclaredXtensaInfo(
      unavailable(
        "The Xtensa_Info note holds non-zero bytes after its terminating NUL.",
      ),
    );
  const lines = descriptor.subarray(0, end).toString("latin1").split("\n");
  return {
    abi: declaration(lines, "ABI", ABI_VALUES),
    literals: declaration(lines, "USE_ABSOLUTE_LITERALS", LITERAL_VALUES),
  };
};
