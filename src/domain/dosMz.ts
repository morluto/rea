import { BinaryReader } from "./binaryContainer.js";
import { err, ok, type Result } from "./result.js";

export const DOS_MZ_FIXED_HEADER_BYTES = 28;

export const hasDosMzMagic = (bytes: Uint8Array): boolean =>
  bytes[0] === 0x4d && bytes[1] === 0x5a;

const dosMzMagic = (bytes: Uint8Array): MzHeaderEvidence["magic"] =>
  bytes.length >= 2
    ? hasDosMzMagic(bytes)
      ? "mz"
      : "other"
    : bytes.length === 1 && bytes[0] !== 0x4d
      ? "other"
      : "incomplete";

export interface DosMzHeaderTruncation {
  readonly offset: 0;
  readonly field: "header";
  readonly availableBytes: number;
  readonly requiredBytes: typeof DOS_MZ_FIXED_HEADER_BYTES;
}

const fixedHeaderTruncation = (
  bytes: Uint8Array,
  fileSize: number,
  magicPrefix: boolean,
): DosMzHeaderTruncation | undefined =>
  Number.isSafeInteger(fileSize) &&
  fileSize >= bytes.length &&
  fileSize < DOS_MZ_FIXED_HEADER_BYTES &&
  (magicPrefix ? dosMzMagic(bytes) !== "other" : hasDosMzMagic(bytes))
    ? {
        offset: 0,
        field: "header",
        availableBytes: fileSize,
        requiredBytes: DOS_MZ_FIXED_HEADER_BYTES,
      }
    : undefined;

export const dosMzFixedHeaderTruncation = (
  bytes: Uint8Array,
  fileSize: number,
): DosMzHeaderTruncation | undefined =>
  fixedHeaderTruncation(bytes, fileSize, false);

export interface DosMzDeclarations {
  readonly lastPageBytes: number;
  readonly pages: number;
  readonly headerBytes: number;
  readonly relocationCount: number;
  readonly relocationTableOffset: number;
  readonly relocationTableEnd: number;
  readonly entrySegment: number;
  readonly entryOffset: number;
}

const fixedDosMzDeclarations = (reader: BinaryReader): DosMzDeclarations => {
  const relocationCount = reader.u16(6);
  const relocationTableOffset = reader.u16(24);
  return {
    lastPageBytes: reader.u16(2),
    pages: reader.u16(4),
    headerBytes: reader.u16(8) * 16,
    relocationCount,
    relocationTableOffset,
    relocationTableEnd: relocationTableOffset + relocationCount * 4,
    entrySegment: reader.u16(22),
    entryOffset: reader.u16(20),
  };
};

export const readDosMzDeclarations = (
  bytes: Buffer,
  fileSize?: number,
): Result<DosMzDeclarations, string> => {
  const extent =
    fileSize === undefined
      ? undefined
      : fixedHeaderTruncation(bytes, fileSize, true);
  if (extent !== undefined)
    return err(
      `truncated DOS MZ header: ${String(extent.availableBytes)} bytes available, at least ${String(extent.requiredBytes)} required`,
    );
  return bytes.length < DOS_MZ_FIXED_HEADER_BYTES || !hasDosMzMagic(bytes)
    ? err("invalid or truncated DOS MZ header")
    : ok(fixedDosMzDeclarations(new BinaryReader(bytes, true, "dos-mz")));
};

export const dosMzDeclaredImageByteLength = ({
  pages,
  lastPageBytes,
}: DosMzDeclarations): Result<number, string> => {
  if (pages === 0 || lastPageBytes > 511)
    return err("invalid DOS MZ page count or final-page size");
  return ok((pages - 1) * 512 + (lastPageBytes === 0 ? 512 : lastPageBytes));
};

export const dosMzImageExtentIssue = (
  imageBytes: number,
  fileSize: number,
): string | undefined =>
  imageBytes > fileSize
    ? `truncated DOS MZ load module: the image ends at byte ${String(imageBytes)} but the file has ${String(fileSize)} bytes`
    : undefined;

const dosModuleOffset = (segment: number, offset: number): number =>
  (segment * 16 + offset) % 0x100000;

export interface DosMzRelocation {
  readonly segment: number;
  readonly offset: number;
  readonly moduleOffset: number;
  readonly fileOffset: number;
}

export interface DosMzHeader {
  readonly headerBytes: number;
  readonly imageBytes: number;
  readonly moduleBytes: number;
  readonly overlayBytes: number;
  readonly relocationCount: number;
  readonly relocationTableOffset: number;
  readonly relocations: readonly DosMzRelocation[];
  readonly entrySegment: number;
  readonly entryOffset: number;
}

export type MzWindowsHeaderObservation =
  | { readonly state: "absent" }
  | { readonly state: "header-needed" }
  | { readonly state: "signature-needed"; readonly offset: number }
  | {
      readonly state: "candidate";
      readonly offset: number;
      readonly signature: "other" | "unobserved";
    }
  | {
      readonly state: "declared";
      readonly offset: number;
      readonly signature: "PE" | "NE" | "LE" | "LX";
    };

export interface MzWindowsHeaderSignatureEvidence {
  readonly offset: number;
  readonly bytes: Buffer;
}

export interface MzWindowsHeaderRecordEvidence {
  readonly offset: number;
  readonly bytes: Buffer;
}

export const mzWindowsHeaderLayoutLimitation = (
  header: Extract<MzWindowsHeaderObservation, { state: "declared" }>,
): string | undefined =>
  header.offset < 64
    ? `Unsupported overlapping ${header.signature} header at file offset ${String(header.offset)}; this reader requires the Windows header outside the 64-byte DOS header`
    : undefined;

export const observeMzWindowsHeader = (
  bytes: Buffer,
  fileSize = bytes.length,
  signatureEvidence?: MzWindowsHeaderSignatureEvidence,
): MzWindowsHeaderObservation =>
  observeWindowsHeader(bytes, fileSize, signatureEvidence);

const observeWindowsHeader = (
  bytes: Buffer,
  fileSize: number,
  signatureEvidence?: MzWindowsHeaderSignatureEvidence,
  declarations?: DosMzDeclarations,
  magic = dosMzMagic(bytes),
): MzWindowsHeaderObservation => {
  if (magic === "other") return { state: "absent" };
  if (bytes.length < 64)
    return fileSize >= 64 ? { state: "header-needed" } : { state: "absent" };
  const reader = new BinaryReader(bytes, true, "dos-mz");
  const fields = declarations ?? fixedDosMzDeclarations(reader);
  const {
    headerBytes,
    relocationCount,
    relocationTableOffset: tableStart,
    relocationTableEnd: tableEnd,
  } = fields;
  const offset = reader.u32(60);
  const inlineSignature =
    offset !== 0 && offset < bytes.length
      ? bytes.subarray(offset, Math.min(offset + 4, bytes.length))
      : undefined;
  const available =
    signatureEvidence?.offset === offset
      ? signatureEvidence.bytes
      : inlineSignature;
  const signature = windowsHeaderSignature(available);
  if (
    headerBytes !== 0 &&
    relocationCount > 0 &&
    tableStart < 64 &&
    tableEnd > 60
  ) {
    const dosOwnsPointer =
      tableStart >= DOS_MZ_FIXED_HEADER_BYTES &&
      dosMzDeclaredImageByteLength(fields).ok;
    if (dosOwnsPointer || offset === 0) return { state: "absent" };
    if (signature === "PE") return { state: "declared", offset, signature };
    return signature === "unobserved" &&
      signatureEvidence?.offset !== offset &&
      fileSize - offset >= 4
      ? { state: "signature-needed", offset }
      : { state: "absent" };
  }
  if (offset === 0) return { state: "absent" };
  if (signature !== "other" && signature !== "unobserved")
    return { state: "declared", offset, signature };
  if (
    headerBytes >= 64 &&
    relocationCount > 0 &&
    tableEnd <= 60 &&
    (signature === "other" || fileSize - offset < 2)
  )
    return { state: "absent" };
  if (headerBytes === 0 || headerBytes >= 64) {
    const remaining = fileSize - offset;
    const needsMore =
      (available === undefined && remaining >= 2) ||
      (available !== undefined && available.length < 2 && remaining >= 2) ||
      (available !== undefined &&
        available.length >= 2 &&
        available.toString("latin1", 0, 2) === "PE" &&
        available.length < 4 &&
        remaining >= 4);
    if (needsMore && signatureEvidence?.offset !== offset)
      return { state: "signature-needed", offset };
    return { state: "candidate", offset, signature };
  }
  if (signature === "other") return { state: "absent" };
  const observedPePrefix =
    available !== undefined &&
    available.length >= 2 &&
    available.toString("latin1", 0, 2) === "PE";
  if (fileSize - offset < (observedPePrefix ? 4 : 2))
    return { state: "absent" };
  return { state: "signature-needed", offset };
};

const windowsHeaderSignature = (
  bytes: Buffer | undefined,
): "PE" | "NE" | "LE" | "LX" | "other" | "unobserved" => {
  if (bytes === undefined || bytes.length < 2) return "unobserved";
  const first = bytes[0];
  const second = bytes[1];
  if (first === 0x4e && second === 0x45) return "NE";
  if (first === 0x4c && second === 0x45) return "LE";
  if (first === 0x4c && second === 0x58) return "LX";
  if (first !== 0x50 || second !== 0x45) return "other";
  if (bytes.length < 4) return "unobserved";
  return bytes[2] === 0 && bytes[3] === 0 ? "PE" : "other";
};

const parseDeclaredDosMzHeader = (
  bytes: Buffer,
  fileSize: number,
  declarations: Result<DosMzDeclarations, string>,
): Result<DosMzHeader, string> => {
  if (!declarations.ok) return declarations;
  if (!Number.isSafeInteger(fileSize) || fileSize < bytes.length)
    return err("invalid DOS MZ file length");
  const extent = dosMzDeclaredImageByteLength(declarations.value);
  if (!extent.ok) return extent;
  const imageBytes = extent.value;
  const {
    headerBytes,
    relocationCount,
    relocationTableOffset,
    relocationTableEnd: tableEnd,
    entryOffset,
    entrySegment,
  } = declarations.value;
  if (headerBytes < DOS_MZ_FIXED_HEADER_BYTES || headerBytes >= imageBytes)
    return err("invalid DOS MZ header size or empty load module");
  const extentIssue = dosMzImageExtentIssue(imageBytes, fileSize);
  if (extentIssue !== undefined) return err(extentIssue);
  if (
    relocationCount > 0 &&
    (relocationTableOffset < DOS_MZ_FIXED_HEADER_BYTES ||
      tableEnd > headerBytes)
  )
    return err("DOS MZ relocation table lies outside its header");
  if (relocationCount > 0 && tableEnd > bytes.length)
    return err(
      `truncated DOS MZ relocation table: the table ends at byte ${String(tableEnd)} but only ${String(bytes.length)} bytes were read`,
    );
  const moduleBytes = imageBytes - headerBytes;
  const relocations = readRelocations(
    bytes,
    relocationTableOffset,
    relocationCount,
    headerBytes,
    moduleBytes,
  );
  if (!relocations.ok) return relocations;
  if (dosModuleOffset(entrySegment, entryOffset) >= moduleBytes)
    return err("DOS MZ entry point lies outside its initialized load module");
  return ok({
    headerBytes,
    imageBytes,
    moduleBytes,
    overlayBytes: fileSize - imageBytes,
    relocationCount,
    relocationTableOffset,
    relocations: relocations.value,
    entrySegment,
    entryOffset,
  });
};

export interface MzHeaderEvidence {
  readonly magic: "mz" | "other" | "incomplete";
  readonly declarations: Result<DosMzDeclarations, string>;
  readonly headerTruncation?: DosMzHeaderTruncation;
  readonly relocationTableRead?: {
    readonly offset: 0;
    readonly byteLength: number;
  };
  readonly dos: Result<DosMzHeader, string>;
  readonly windowsHeader: MzWindowsHeaderObservation;
}

export const parseMzHeaderEvidence = (
  bytes: Buffer,
  fileSize = bytes.length,
  signatureEvidence?: MzWindowsHeaderSignatureEvidence,
): MzHeaderEvidence =>
  parseDeclaredMzHeaderEvidence(
    bytes,
    fileSize,
    readDosMzDeclarations(bytes, fileSize),
    signatureEvidence,
  );

export const parseDeclaredMzHeaderEvidence = (
  bytes: Buffer,
  fileSize: number,
  declarations: Result<DosMzDeclarations, string>,
  signatureEvidence?: MzWindowsHeaderSignatureEvidence,
): MzHeaderEvidence => {
  const magic = dosMzMagic(bytes);
  const fields = declarations.ok ? declarations.value : undefined;
  const headerTruncation = fields
    ? undefined
    : fixedHeaderTruncation(bytes, fileSize, true);
  const needed =
    fields !== undefined &&
    Number.isSafeInteger(fileSize) &&
    fileSize >= bytes.length &&
    fields.relocationCount > 0 &&
    fields.relocationTableEnd > bytes.length &&
    fields.relocationTableEnd <= fields.headerBytes &&
    fields.relocationTableEnd <= fileSize;
  return {
    magic,
    declarations,
    ...(headerTruncation === undefined ? {} : { headerTruncation }),
    ...(needed
      ? {
          relocationTableRead: {
            offset: 0 as const,
            byteLength: fields.relocationTableEnd,
          },
        }
      : {}),
    dos: parseDeclaredDosMzHeader(bytes, fileSize, declarations),
    windowsHeader: observeWindowsHeader(
      bytes,
      fileSize,
      signatureEvidence,
      fields,
      magic,
    ),
  };
};

export const withMzWindowsHeaderSignature = (
  bytes: Buffer,
  fileSize: number,
  evidence: MzHeaderEvidence,
  signature: MzWindowsHeaderSignatureEvidence,
): MzHeaderEvidence => ({
  ...evidence,
  windowsHeader: observeWindowsHeader(
    bytes,
    fileSize,
    signature,
    evidence.declarations.ok ? evidence.declarations.value : undefined,
    evidence.magic,
  ),
});

const readRelocations = (
  bytes: Buffer,
  relocationTableOffset: number,
  relocationCount: number,
  headerBytes: number,
  moduleBytes: number,
): Result<readonly DosMzRelocation[], string> => {
  const reader = new BinaryReader(bytes, true, "dos-mz");
  const relocations: DosMzRelocation[] = [];
  for (let index = 0; index < relocationCount; index += 1) {
    const record = relocationTableOffset + index * 4;
    const offset = reader.u16(record);
    const segment = reader.u16(record + 2);
    const moduleOffset = dosModuleOffset(segment, offset);
    if (moduleOffset + 2 > moduleBytes)
      return err(`DOS MZ relocation ${index} points outside its load module`);
    relocations.push({
      segment,
      offset,
      moduleOffset,
      fileOffset: headerBytes + moduleOffset,
    });
  }
  return ok(relocations);
};
