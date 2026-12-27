import { jsonStringByteLength } from "../domain/jsonStringByteLength.js";
import type {
  BinaryTarget,
  PdbCompanion,
  PeCodeViewRecord,
} from "../domain/binaryTargetTypes.js";
import {
  ghidraPdbLimitations,
  type GhidraSessionInfo,
} from "./GhidraSessionValues.js";

const PDB_LOCATOR_INLINE_BYTE_BUDGET = 1024;
const NOT_ADMITTED_SUFFIX =
  " REA does not admit a caller-selected PDB companion.";

const admittedPdbSentence = (companion: PdbCompanion): string =>
  `REA admitted the caller-selected PDB ${companion.sourcePath} (sha256 ${companion.sha256}; GUID ${companion.guid} and age ${String(companion.age)} equal the CodeView record). REA stages a copy named ${companion.stagedFileName} beside the private import when it imports the program; a restored project is not staged again. Admission is not evidence that Ghidra applied its symbols or types; read Ghidra's reported load state.`;

const reportedPdbMatchesDeclaration = (
  declared: PeCodeViewRecord,
  reported: NonNullable<GhidraSessionInfo["pdb"]>,
): boolean => {
  if (
    declared.pdbPath === null ||
    reported.resource_limit?.omitted_attributes.some(
      (attribute) =>
        attribute === "file" || attribute === "guid" || attribute === "age",
    ) ||
    (reported.file !== declared.pdbPath &&
      reported.file !== declared.pdbFileName) ||
    reported.age === null ||
    !/^(?:0x)?[0-9a-f]+$/iu.test(reported.age) ||
    Number.parseInt(reported.age, 16) !== declared.age
  )
    return false;
  if (declared.guid === null) return reported.guid === null;
  if (reported.guid === null) return false;
  let guid = reported.guid;
  if (guid.startsWith("{") && guid.endsWith("}")) guid = guid.slice(1, -1);
  if (
    !/^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.test(
      guid,
    )
  )
    return false;
  return (
    guid.replaceAll("-", "").toLowerCase() ===
    declared.guid.replaceAll("-", "").toLowerCase()
  );
};

const pdbLocatorFitsInlineBudget = (value: string): boolean => {
  if (value.length * 6 + 2 <= PDB_LOCATOR_INLINE_BYTE_BUDGET) return true;
  if (value.length + 2 > PDB_LOCATOR_INLINE_BYTE_BUDGET) return false;
  return jsonStringByteLength(value) <= PDB_LOCATOR_INLINE_BYTE_BUDGET;
};

const declaredPdbLocator = (record: PeCodeViewRecord): string => {
  if (
    record.pdbFileName !== null &&
    pdbLocatorFitsInlineBudget(record.pdbFileName)
  )
    return JSON.stringify(record.pdbFileName);
  const prefix = "(path encoding unknown; original path bytes 0x";
  if (
    record.pdbFileName === null &&
    prefix.length + record.pdbPathBytesHex.length + 1 <=
      PDB_LOCATOR_INLINE_BYTE_BUDGET
  )
    return `${prefix}${record.pdbPathBytesHex})`;
  return `(declared locator${record.pdbFileName === null ? " with unknown path encoding" : ""} omitted from this inline caveat: ${PDB_LOCATOR_INLINE_BYTE_BUDGET}-byte resource budget)`;
};

export const ghidraPePdbLimitations = (
  target: BinaryTarget,
  pdb: GhidraSessionInfo["pdb"],
): readonly string[] => {
  if (target.format !== "pe") return [];
  const admitted = target.pdbCompanion;
  const withoutRefusal = (line: string): string =>
    admitted === undefined ? line : line.replace(NOT_ADMITTED_SUFFIX, "");
  const reported = [
    ...ghidraPdbLimitations(pdb).map(withoutRefusal),
    ...(admitted === undefined ? [] : [admittedPdbSentence(admitted)]),
  ];
  if (admitted !== undefined && target.codeView === undefined) return reported;
  if (
    target.codeView === undefined ||
    (pdb !== undefined && reportedPdbMatchesDeclaration(target.codeView, pdb))
  )
    return reported;
  const { guid, age } = target.codeView;
  const locator = declaredPdbLocator(target.codeView);
  const identity =
    guid === null
      ? `age (decimal) ${age}`
      : `GUID ${guid}, age (decimal) ${age}`;
  const state =
    pdb === undefined
      ? "Ghidra did not report PDB attributes; load state unknown"
      : pdb.loaded === false
        ? "Ghidra reports not loaded"
        : pdb.loaded === true
          ? "Ghidra reports a loaded PDB; this declared identity is not an independent matching-PDB attestation"
          : "Ghidra reports load state unknown";
  const comparison =
    pdb !== undefined &&
    [pdb.file, pdb.guid, pdb.age].some((value) => value !== null)
      ? " Reported and declared PDB observations are retained separately; equivalence is not established."
      : "";
  const declared = `The PE CodeView record references PDB ${locator} (${identity}); ${state}.${comparison} Original PDB names and types may be missing. Use list_procedures and address-based analysis to inspect recovered functions.${NOT_ADMITTED_SUFFIX}`;
  const final = withoutRefusal(declared);
  if (pdb !== undefined) return [...reported, final];
  return admitted === undefined
    ? [final]
    : [final, admittedPdbSentence(admitted)];
};
