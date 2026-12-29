import { inflateRawSync } from "node:zlib";
import { BinaryReader } from "../domain/binaryContainer.js";
import { formatBinaryGuid } from "../domain/binaryGuid.js";

import type { ManagedParseIssue } from "../domain/managed/managedArtifact.js";

import type { ManagedPeLayout } from "../domain/managed/managedPeReader.js";

const DEBUG_DIRECTORY_ENTRY_SIZE = 28;
const DEBUG_TYPE_CODEVIEW = 2;
const DEBUG_TYPE_EMBEDDED_PORTABLE_PDB = 17;
const MAX_EMBEDDED_PDB_BYTES = 128 * 1024 * 1024;
const MAX_DEBUG_DIRECTORY_ISSUES = 64;
const MAX_CODEVIEW_PATH_BYTES = 64 * 1024;
const MAX_DEBUG_DIRECTORY_ENTRIES = 4096;

export interface CodeViewIdentity {
  readonly kind: "rsds" | "nb10" | "other";
  readonly signature: number;
  readonly guid: string | null;
  readonly age: number | null;
  readonly stamp: number | null;
  readonly declaredPath: string | null;
  readonly isPortable: boolean;
}

export interface ManagedDebugDeclaration {
  readonly codeview: CodeViewIdentity | null;
  readonly codeViewIncomplete: boolean;
  readonly embeddedPortablePdb:
    | { readonly state: "absent" | "unresolved" }
    | {
        readonly state: "located";
        readonly offset: number;
        readonly size: number;
      };
  readonly issues: readonly ManagedParseIssue[];
  readonly omitted: number;
  readonly degraded: boolean;
}

const scope = "pe.debug-directory";

const directoryIssue = (
  detail: string,
  offset: number | null,
): ManagedParseIssue => ({ code: "invalid-directory", scope, detail, offset });

const pushIssue = (
  issues: ManagedParseIssue[],
  detail: string,
  offset: number | null,
): boolean => {
  if (issues.length >= MAX_DEBUG_DIRECTORY_ISSUES) return false;
  issues.push(directoryIssue(detail, offset));
  return true;
};

type IssueReporter = (detail: string, offset: number | null) => void;

const readEntryDataOffset = (
  bytes: Buffer,
  pe: ManagedPeLayout,
  dataRva: number,
  dataPointer: number,
  dataSize: number,
): number | null => {
  if (dataPointer > 0 && dataPointer <= bytes.length - dataSize)
    return dataPointer;
  if (dataRva === 0) return null;
  try {
    return pe.rvaToOffset(dataRva, dataSize, `${scope}.entry-data`);
  } catch {
    return null;
  }
};

const readCodeView = (
  reader: BinaryReader,
  dataOffset: number,
  dataSize: number,
  entryOffset: number,
  isPortable: boolean,
  report: IssueReporter,
): CodeViewIdentity | null => {
  if (dataSize < 4) {
    report("CodeView entry data is shorter than its signature", dataOffset);
    return null;
  }
  const signature = reader.u32(dataOffset);
  if (signature === 0x5344_5352) {
    if (dataSize < 24) {
      report("RSDS entry is shorter than GUID + age", dataOffset);
      return null;
    }
    let pathBytes = reader.bytes.subarray(
      dataOffset + 24,
      dataOffset + dataSize,
    );
    if (pathBytes.length > MAX_CODEVIEW_PATH_BYTES) {
      report(
        `CodeView RSDS path is ${String(pathBytes.length)} bytes; retaining the first ${String(MAX_CODEVIEW_PATH_BYTES)}`,
        dataOffset,
      );
      pathBytes = pathBytes.subarray(0, MAX_CODEVIEW_PATH_BYTES);
    }
    const terminator = pathBytes.indexOf(0);
    const declaredPath =
      pathBytes
        .subarray(0, terminator === -1 ? pathBytes.length : terminator)
        .toString("utf8") || null;
    return {
      kind: "rsds",
      signature,
      guid: formatBinaryGuid(reader, dataOffset + 4),
      age: reader.u32(dataOffset + 20),
      stamp: reader.u32(entryOffset + 4),
      declaredPath,
      isPortable,
    };
  }
  return {
    kind: signature === 0x3031_424e ? "nb10" : "other",
    signature,
    guid: null,
    age: null,
    stamp: null,
    declaredPath: null,
    isPortable: false,
  };
};

const sameCodeViewIdentity = (
  left: CodeViewIdentity,
  right: CodeViewIdentity,
) =>
  left.guid === right.guid &&
  left.age === right.age &&
  left.stamp === right.stamp &&
  left.isPortable === right.isPortable;

const describeCodeViewIdentity = ({
  guid,
  age,
  stamp,
  isPortable,
}: CodeViewIdentity) =>
  `GUID ${guid}, age ${String(age)}, timestamp ${String(stamp)}, portable marker ${String(isPortable)}`;

export const readManagedDebugDirectory = (
  bytes: Buffer,
  pe: ManagedPeLayout,
): ManagedDebugDeclaration => {
  const issues: ManagedParseIssue[] = [];
  let codeview: CodeViewIdentity | null = null;
  let codeViewIncomplete = false;
  let codeViewConflict = false;
  let codeViewPathConflict = false;
  let embedded: { offset: number; size: number } | null = null;
  let embeddedUnresolved = false;
  let omitted = 0;
  let degraded = false;
  const report: IssueReporter = (detail, offset) => {
    if (!pushIssue(issues, detail, offset)) omitted += 1;
  };
  const degrade: IssueReporter = (detail, offset) => {
    report(detail, offset);
    degraded = true;
  };
  const degradeDirectory: IssueReporter = (detail, offset) => {
    codeViewIncomplete = true;
    degrade(detail, offset);
  };
  const done = (): ManagedDebugDeclaration => ({
    codeview:
      codeViewConflict || codeview === null
        ? null
        : codeViewPathConflict
          ? { ...codeview, declaredPath: null }
          : codeview,
    codeViewIncomplete,
    embeddedPortablePdb: embeddedUnresolved
      ? { state: "unresolved" }
      : embedded === null
        ? { state: "absent" }
        : { state: "located", ...embedded },
    issues,
    omitted,
    degraded,
  });
  const directory = pe.debugDirectory;
  if (directory.kind === "absent") return done();
  if (directory.kind === "unreadable") {
    issues.push(directory.issue);
    degraded = true;
    codeViewIncomplete = true;
    return done();
  }
  const { rva, size } = directory.directory;
  if (rva === 0 || size === 0) {
    degradeDirectory("Debug directory lacks an RVA or size", null);
    return done();
  }
  if (size % DEBUG_DIRECTORY_ENTRY_SIZE !== 0) {
    degradeDirectory(
      `Debug directory size ${String(size)} is not a multiple of the 28-byte entry`,
      null,
    );
    return done();
  }
  const declaredCount = size / DEBUG_DIRECTORY_ENTRY_SIZE;
  const count = Math.min(declaredCount, MAX_DEBUG_DIRECTORY_ENTRIES);
  if (declaredCount > MAX_DEBUG_DIRECTORY_ENTRIES)
    degradeDirectory(
      `Debug directory declares ${String(declaredCount)} entries; enumeration stops at ${String(MAX_DEBUG_DIRECTORY_ENTRIES)}`,
      null,
    );
  let tableOffset: number;
  try {
    tableOffset = pe.rvaToOffset(rva, size, scope);
  } catch {
    degradeDirectory("Debug directory RVA is not file-backed", null);
    return done();
  }
  const reader = new BinaryReader(bytes, true, scope);
  for (let index = 0; index < count; index += 1) {
    const entryOffset = tableOffset + index * DEBUG_DIRECTORY_ENTRY_SIZE;
    const type = reader.u32(entryOffset + 12);
    const isPortable =
      type === DEBUG_TYPE_CODEVIEW && reader.u16(entryOffset + 10) === 0x504d;
    const dataSize = reader.u32(entryOffset + 16);
    const dataRva = reader.u32(entryOffset + 20);
    const dataPointer = reader.u32(entryOffset + 24);
    const dataOffset = readEntryDataOffset(
      bytes,
      pe,
      dataRva,
      dataPointer,
      dataSize,
    );
    if (dataOffset === null) {
      if (isPortable) codeViewIncomplete = true;
      if (type === DEBUG_TYPE_EMBEDDED_PORTABLE_PDB) embeddedUnresolved = true;
      if (
        type === DEBUG_TYPE_CODEVIEW ||
        type === DEBUG_TYPE_EMBEDDED_PORTABLE_PDB
      )
        degrade(
          `Debug entry ${String(index)} data is not file-backed`,
          entryOffset,
        );
      else
        report(
          `Debug entry ${String(index)} data is not file-backed`,
          entryOffset,
        );
      continue;
    }
    if (type === DEBUG_TYPE_CODEVIEW) {
      const parsed = readCodeView(
        reader,
        dataOffset,
        dataSize,
        entryOffset,
        isPortable,
        report,
      );
      if (parsed?.kind === "rsds") {
        if (codeview === null) codeview = parsed;
        else if (!sameCodeViewIdentity(codeview, parsed)) {
          codeViewConflict = true;
          degrade(
            `Competing CodeView identities: ${describeCodeViewIdentity(codeview)} versus ${describeCodeViewIdentity(parsed)}`,
            entryOffset,
          );
        } else if (
          !codeViewPathConflict &&
          codeview.declaredPath !== parsed.declaredPath
        ) {
          codeViewPathConflict = true;
          degrade(
            "CodeView declarations give different paths for the same identity",
            entryOffset,
          );
        }
      } else {
        degraded = true;
        if (isPortable) codeViewIncomplete = true;
        if (parsed !== null)
          report(
            `CodeView entry ${String(index)} uses a non-RSDS signature 0x${parsed.signature.toString(16).padStart(8, "0")}`,
            dataOffset,
          );
      }
    }
    if (type === DEBUG_TYPE_EMBEDDED_PORTABLE_PDB) {
      if (embedded === null) embedded = { offset: dataOffset, size: dataSize };
      else if (embedded.offset !== dataOffset || embedded.size !== dataSize) {
        embeddedUnresolved = true;
        degrade(
          `Competing embedded Portable PDB ranges: offset ${String(embedded.offset)} size ${String(embedded.size)} versus offset ${String(dataOffset)} size ${String(dataSize)}`,
          entryOffset,
        );
      }
    }
  }
  return done();
};

export const extractEmbeddedPortablePdb = (
  bytes: Buffer,
  embedded: { readonly offset: number; readonly size: number },
  report: (issue: ManagedParseIssue) => void,
): Buffer | null => {
  const { offset, size } = embedded;
  const fail = (detail: string, at: number | null): null => {
    report(directoryIssue(detail, at));
    return null;
  };
  if (offset < 0 || size < 8 || offset > bytes.length - size)
    return fail("Embedded Portable PDB entry is truncated", offset);
  const reader = new BinaryReader(bytes, true, scope);
  if (reader.u32(offset) !== 0x4244_504d)
    return fail("Embedded Portable PDB does not start with MPDB", offset);
  const uncompressedSize = reader.u32(offset + 4);
  if (uncompressedSize > MAX_EMBEDDED_PDB_BYTES)
    return fail(
      `Embedded Portable PDB declares ${String(uncompressedSize)} bytes, above the ${String(MAX_EMBEDDED_PDB_BYTES)}-byte embedded PDB cap`,
      offset + 4,
    );
  try {
    const result = inflateRawSync(bytes.subarray(offset + 8, offset + size), {
      maxOutputLength: uncompressedSize + 1,
    });
    if (result.length !== uncompressedSize)
      return fail(
        `Embedded Portable PDB inflated to ${String(result.length)} bytes, expected ${String(uncompressedSize)}`,
        offset + 4,
      );
    return result;
  } catch {
    return fail("Embedded Portable PDB deflate stream is invalid", offset + 8);
  }
};
