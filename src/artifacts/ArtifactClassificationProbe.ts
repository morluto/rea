import {
  ArtifactDocumentProbe,
  type ArtifactDocumentFormat,
} from "../domain/artifactDocument.js";
import type { AsarHeaderAdmission } from "../config/asarHeaderAdmission.js";
import {
  createXmlPlistSignatureProbe,
  MAX_XML_PLIST_PROBE_BYTES,
} from "../domain/apple/appleArchiveFormat.js";
import {
  readFatContainerHeader,
  readFatContainerTable,
  readFatHeaderPrefix,
  readMachoHeaderPrefixFacts,
  type FatContainerHeader,
  type FatContainerTable,
  type FatHeaderPrefix,
  type MachoHeaderPrefixFacts,
} from "../domain/apple/machoContainer.js";
import {
  hasDosMzMagic,
  observeMzWindowsHeader,
  type MzWindowsHeaderRecordEvidence,
  type MzWindowsHeaderSignatureEvidence,
} from "../domain/dosMz.js";
import {
  MAX_PE_OPTIONAL_HEADER_BYTES,
  PE_RECORD_HEADER_BYTES,
} from "../domain/binaryTarget.js";
import { ANDROID_SUPER_RECOGNITION_BYTES } from "../domain/firmware/androidSuperImage.js";
import { DFUSE_SUFFIX_BYTES } from "../domain/firmware/dfuse.js";
import {
  ISO9660_DESCRIPTOR_OFFSET,
  ISO9660_SIGNATURE_BYTES,
} from "../domain/iso9660/iso9660Structures.js";
import {
  hasJvmClassHeader,
  MAX_JVM_CLASS_IDENTITY_BYTES,
} from "../domain/java/jvmClassFile.js";
import { KubernetesAuditEventProbe } from "../domain/linux/kubernetesAuditEventProbe.js";
import { gzipTarProbePrefixBytes } from "../domain/tarFormat.js";
import {
  amigaHunkPrefixDecision,
  amigaHunkPrefixGrowth,
} from "../domain/amigaHunk.js";
import {
  createAsarHeaderSignatureProbe,
  type FinalAsarHeaderProbeObservation,
} from "../resources/index.js";

export const ARTIFACT_CLASSIFICATION_PREFIX_BYTES =
  ANDROID_SUPER_RECOGNITION_BYTES;
const ARTIFACT_CLASSIFICATION_SUFFIX_BYTES = DFUSE_SUFFIX_BYTES;

export interface ArtifactClassificationEvidence {
  readonly prefix: Buffer;
  readonly suffix?: Buffer;
  /** The first ISO 9660 descriptor signature, when the stream reached it. */
  readonly iso9660Descriptor?: Buffer;
  readonly documentFormat?: ArtifactDocumentFormat | null;
  readonly kubernetesAuditEvent?: boolean;
  readonly xmlPlistSignature: boolean;
  readonly asarHeader: FinalAsarHeaderProbeObservation;
  readonly fatHeader: FatContainerHeader;
  readonly jvmClassScanLimited?: true;
  readonly fatSliceHeadersByOffset: ReadonlyMap<number, MachoHeaderPrefixFacts>;
  readonly mzWindowsHeaderSignature?: MzWindowsHeaderSignatureEvidence;
  readonly mzWindowsHeaderRecord?: MzWindowsHeaderRecordEvidence;
}

const observeFatSliceHeaders = (input: {
  readonly table: Extract<FatContainerTable, { state: "parsed" }>;
  readonly observedHeaders: Map<number, MachoHeaderPrefixFacts>;
  readonly partialHeaders: Map<
    number,
    { readonly bytes: Buffer; count: number }
  >;
  readonly streamOffset: number;
  readonly bytes: Uint8Array;
}): void => {
  const { table, observedHeaders, partialHeaders, streamOffset, bytes } = input;
  for (const slice of table.slices) {
    if (observedHeaders.has(slice.offset) && !partialHeaders.has(slice.offset))
      continue;
    const headerLength = Math.min(12, slice.size);
    const headerEnd = slice.offset + headerLength;
    if (!Number.isSafeInteger(headerEnd)) continue;
    const start = Math.max(slice.offset, streamOffset);
    const end = Math.min(headerEnd, streamOffset + bytes.length);
    if (start >= end) continue;
    let pending = partialHeaders.get(slice.offset);
    if (pending === undefined) {
      pending = { bytes: Buffer.alloc(12), count: 0 };
      partialHeaders.set(slice.offset, pending);
    }
    pending.bytes.set(
      bytes.subarray(start - streamOffset, end - streamOffset),
      start - slice.offset,
    );
    pending.count += end - start;
    observedHeaders.set(
      slice.offset,
      readMachoHeaderPrefixFacts(
        pending.bytes.subarray(0, Math.min(pending.count, headerLength)),
      ),
    );
    if (pending.count === headerLength) {
      partialHeaders.delete(slice.offset);
    }
  }
};

const NO_FAT_SLICE_HEADERS: ReadonlyMap<number, MachoHeaderPrefixFacts> =
  new Map();

const finishClassificationEvidence = (
  prefix: Buffer,
  suffix: Buffer | undefined,
  iso9660Descriptor: Buffer | undefined,
  xmlPlistSignature: boolean,
  finalHeader: FatContainerHeader,
  asarHeader: FinalAsarHeaderProbeObservation,
  sliceHeadersByOffset: Map<number, MachoHeaderPrefixFacts> | undefined,
  mzWindowsHeaderSignature: MzWindowsHeaderSignatureEvidence | undefined,
  mzWindowsHeaderRecord: MzWindowsHeaderRecordEvidence | undefined,
  kubernetesAuditEvent: boolean | undefined,
): ArtifactClassificationEvidence => {
  if (finalHeader.state === "parsed") {
    sliceHeadersByOffset ??= new Map();
    for (let index = 0; index < finalHeader.slices.length; index += 1) {
      const slice = finalHeader.slices[index];
      if (slice === undefined || sliceHeadersByOffset.has(slice.offset))
        continue;
      const available = Math.max(
        0,
        Math.min(slice.size, prefix.length - slice.offset),
      );
      if (available === 0) continue;
      sliceHeadersByOffset.set(
        slice.offset,
        readMachoHeaderPrefixFacts(
          prefix.subarray(slice.offset, slice.offset + available),
        ),
      );
    }
  }
  return {
    prefix,
    ...(suffix === undefined ? {} : { suffix }),
    ...(iso9660Descriptor === undefined ? {} : { iso9660Descriptor }),
    xmlPlistSignature,
    ...(kubernetesAuditEvent === undefined ? {} : { kubernetesAuditEvent }),
    asarHeader,
    fatHeader: finalHeader,
    fatSliceHeadersByOffset:
      finalHeader.state === "parsed"
        ? (sliceHeadersByOffset ?? NO_FAT_SLICE_HEADERS)
        : NO_FAT_SLICE_HEADERS,
    ...(mzWindowsHeaderSignature === undefined
      ? {}
      : { mzWindowsHeaderSignature }),
    ...(mzWindowsHeaderRecord === undefined ? {} : { mzWindowsHeaderRecord }),
  };
};

export const createArtifactClassificationProbe = (
  asarHeaderAdmission?: AsarHeaderAdmission,
  source: "root" | "member" | "digest" = "root",
  fileSize?: number,
) => {
  const xml = createXmlPlistSignatureProbe();
  const asar = createAsarHeaderSignatureProbe(asarHeaderAdmission);
  const document =
    source === "digest" ? undefined : new ArtifactDocumentProbe(fileSize);
  const kubernetesAudit = new KubernetesAuditEventProbe();
  const blocks: Buffer[] = [];
  let retainedBytes = 0;
  let observedBytes = 0;
  let amigaPrefixLimit = ARTIFACT_CLASSIFICATION_PREFIX_BYTES;
  let fatPrefix: FatHeaderPrefix | undefined;
  let fatTable: FatContainerTable | undefined;
  let fatSliceHeadersByOffset: Map<number, MachoHeaderPrefixFacts> | undefined;
  let partialFatHeaders:
    | Map<number, { readonly bytes: Buffer; count: number }>
    | undefined;
  let mzWindowsHeaderSignature: MzWindowsHeaderSignatureEvidence | undefined;
  let mzWindowsHeaderRecord: MzWindowsHeaderRecordEvidence | undefined;
  let mzWindowsHeaderOffset: number | undefined;
  let mzHeaderChecked = false;
  const suffixBuffer = Buffer.allocUnsafe(ARTIFACT_CLASSIFICATION_SUFFIX_BYTES);
  let suffixLength = 0;
  let isoDescriptor: Buffer | undefined;
  let isoDescriptorBytes = 0;
  const observeIsoDescriptor = (
    sourceOffset: number,
    bytes: Uint8Array,
  ): void => {
    const start = Math.max(
      ISO9660_DESCRIPTOR_OFFSET + isoDescriptorBytes,
      sourceOffset,
    );
    const end = Math.min(
      ISO9660_DESCRIPTOR_OFFSET + ISO9660_SIGNATURE_BYTES,
      sourceOffset + bytes.length,
    );
    if (start >= end) return;
    (isoDescriptor ??= Buffer.alloc(ISO9660_SIGNATURE_BYTES)).set(
      bytes.subarray(start - sourceOffset, end - sourceOffset),
      start - ISO9660_DESCRIPTOR_OFFSET,
    );
    isoDescriptorBytes = end - ISO9660_DESCRIPTOR_OFFSET;
  };
  const observeSuffix = (bytes: Uint8Array): void => {
    if (bytes.length === 0) return;
    if (bytes.length >= ARTIFACT_CLASSIFICATION_SUFFIX_BYTES) {
      suffixBuffer.set(
        bytes.subarray(bytes.length - ARTIFACT_CLASSIFICATION_SUFFIX_BYTES),
        0,
      );
      suffixLength = ARTIFACT_CLASSIFICATION_SUFFIX_BYTES;
      return;
    }
    if (suffixLength + bytes.length <= ARTIFACT_CLASSIFICATION_SUFFIX_BYTES) {
      suffixBuffer.set(bytes, suffixLength);
      suffixLength += bytes.length;
      return;
    }
    const keep = ARTIFACT_CLASSIFICATION_SUFFIX_BYTES - bytes.length;
    suffixBuffer.copyWithin(0, suffixLength - keep, suffixLength);
    suffixBuffer.set(bytes, keep);
    suffixLength = ARTIFACT_CLASSIFICATION_SUFFIX_BYTES;
  };
  const observeWindow = (
    current: { readonly offset: number; readonly bytes: Buffer } | undefined,
    maximum: number,
    offset: number,
    sourceOffset: number,
    sourceBytes: Uint8Array,
  ): { readonly offset: number; readonly bytes: Buffer } | undefined => {
    if (!Number.isSafeInteger(offset) || offset < 0) return current;
    const start = Math.max(offset, sourceOffset);
    const end = Math.min(offset + maximum, sourceOffset + sourceBytes.length);
    if (start >= end) return current;
    const window = Buffer.alloc(maximum);
    const previous = current?.offset === offset ? current.bytes : undefined;
    previous?.copy(window);
    let observedLength = previous?.length ?? 0;
    if (start <= offset + observedLength) {
      window.set(
        sourceBytes.subarray(start - sourceOffset, end - sourceOffset),
        start - offset,
      );
      observedLength = Math.max(observedLength, end - offset);
    }
    if (observedLength === 0) return current;
    return { offset, bytes: window.subarray(0, observedLength) };
  };
  const observeSignatureWindow = (
    offset: number,
    sourceOffset: number,
    sourceBytes: Uint8Array,
  ): void => {
    mzWindowsHeaderSignature = observeWindow(
      mzWindowsHeaderSignature,
      4,
      offset,
      sourceOffset,
      sourceBytes,
    );
  };
  const observeRecordWindow = (
    offset: number,
    sourceOffset: number,
    sourceBytes: Uint8Array,
  ): void => {
    mzWindowsHeaderRecord = observeWindow(
      mzWindowsHeaderRecord,
      PE_RECORD_HEADER_BYTES + MAX_PE_OPTIONAL_HEADER_BYTES,
      offset,
      sourceOffset,
      sourceBytes,
    );
  };
  const retain = (bytes: Uint8Array): void => {
    let offset = 0;
    while (offset < bytes.length) {
      const blockOffset = retainedBytes % ARTIFACT_CLASSIFICATION_PREFIX_BYTES;
      if (blockOffset === 0)
        blocks.push(Buffer.allocUnsafe(ARTIFACT_CLASSIFICATION_PREFIX_BYTES));
      const count = Math.min(
        ARTIFACT_CLASSIFICATION_PREFIX_BYTES - blockOffset,
        bytes.length - offset,
      );
      blocks[blocks.length - 1]!.set(
        bytes.subarray(offset, offset + count),
        blockOffset,
      );
      retainedBytes += count;
      offset += count;
    }
  };
  let jvmMember = false;
  const retainedPrefix = (): Buffer => {
    if (blocks.length === 0) return Buffer.alloc(0);
    if (blocks.length === 1 || jvmMember)
      return blocks[0]!.subarray(0, retainedBytes);
    return Buffer.concat(blocks, retainedBytes);
  };
  let signatureLimit: number | undefined;
  const signaturePrefixLimit = (): number => {
    if (retainedBytes < ARTIFACT_CLASSIFICATION_PREFIX_BYTES)
      return ARTIFACT_CLASSIFICATION_PREFIX_BYTES;
    if (amigaPrefixLimit !== 0 && retainedBytes >= amigaPrefixLimit) {
      const fileSize = Number.MAX_SAFE_INTEGER;
      const decision = amigaHunkPrefixDecision(retainedPrefix(), fileSize);
      amigaPrefixLimit =
        decision?.state === "needs-prefix"
          ? amigaHunkPrefixGrowth(retainedBytes, decision.bytes, fileSize)
          : 0;
    }
    if (signatureLimit === undefined) {
      jvmMember = source === "member" && hasJvmClassHeader(blocks[0]!);
      signatureLimit = jvmMember
        ? MAX_JVM_CLASS_IDENTITY_BYTES
        : Math.max(
            ARTIFACT_CLASSIFICATION_PREFIX_BYTES,
            gzipTarProbePrefixBytes(blocks[0]!),
          );
    }
    return Math.max(signatureLimit, amigaPrefixLimit);
  };

  const retainedPrefixLimit = (): number =>
    Math.max(
      signaturePrefixLimit(),
      xml.state === "pending" &&
        retainedBytes >= ARTIFACT_CLASSIFICATION_PREFIX_BYTES
        ? MAX_XML_PLIST_PROBE_BYTES
        : 0,
    );
  const retainPrefix = (bytes: Uint8Array): void => {
    let offset = 0;
    while (offset < bytes.length) {
      const limit = retainedPrefixLimit();
      if (retainedBytes >= limit) break;
      const selected = bytes.subarray(
        offset,
        offset + Math.min(limit - retainedBytes, bytes.length - offset),
      );
      retain(selected);
      xml.write(selected);
      offset += selected.length;
    }
  };

  return {
    get length(): number {
      return observedBytes;
    },
    get limit(): number {
      if (observedBytes < ARTIFACT_CLASSIFICATION_PREFIX_BYTES)
        return ARTIFACT_CLASSIFICATION_PREFIX_BYTES;
      return Math.max(
        retainedPrefixLimit(),
        asar.observation.state === "pending" ? asar.limit : 0,
        document?.limit ?? 0,
        kubernetesAudit.limit,
      );
    },
    write(bytes: Uint8Array): void {
      const streamOffset = observedBytes;
      asar.write(bytes);
      document?.write(bytes);
      kubernetesAudit.write(bytes);
      retainPrefix(bytes);
      if (fatPrefix === undefined && retainedBytes >= 8)
        fatPrefix = readFatHeaderPrefix(retainedPrefix());
      if (
        fatTable === undefined &&
        fatPrefix?.state === "parsed" &&
        retainedBytes >= fatPrefix.tableEnd
      )
        fatTable = readFatContainerTable(retainedPrefix());
      if (fatTable?.state === "parsed")
        observeFatSliceHeaders({
          table: fatTable,
          observedHeaders: (fatSliceHeadersByOffset ??= new Map()),
          partialHeaders: (partialFatHeaders ??= new Map()),
          streamOffset,
          bytes,
        });
      if (!mzHeaderChecked && retainedBytes >= 64) {
        mzHeaderChecked = true;
        const prefix = retainedPrefix();
        if (hasDosMzMagic(prefix)) {
          const windowsHeader = observeMzWindowsHeader(
            prefix,
            Number.MAX_SAFE_INTEGER,
          );
          if (
            windowsHeader.state === "signature-needed" ||
            (windowsHeader.state === "declared" &&
              windowsHeader.signature === "PE")
          ) {
            mzWindowsHeaderOffset = windowsHeader.offset;
            if (windowsHeader.offset < prefix.length) {
              const inline = prefix.subarray(
                windowsHeader.offset,
                Math.min(windowsHeader.offset + 4, prefix.length),
              );
              mzWindowsHeaderSignature = {
                offset: windowsHeader.offset,
                bytes: inline,
              };
            }
          }
        }
      }
      if (mzWindowsHeaderOffset !== undefined) {
        observeSignatureWindow(mzWindowsHeaderOffset, streamOffset, bytes);
        observeRecordWindow(mzWindowsHeaderOffset, streamOffset, bytes);
      }
      observeSuffix(bytes);
      observeIsoDescriptor(streamOffset, bytes);
      observedBytes += bytes.length;
    },
    finish(archiveBytes: number): ArtifactClassificationEvidence {
      const prefix = retainedPrefix();
      const identityBytes =
        jvmMember && blocks.length > 1 && retainedBytes === archiveBytes
          ? Buffer.concat(blocks, retainedBytes)
          : prefix;
      const evidence = finishClassificationEvidence(
        prefix,
        observedBytes === archiveBytes
          ? suffixBuffer.subarray(0, suffixLength)
          : undefined,
        isoDescriptorBytes === ISO9660_SIGNATURE_BYTES
          ? Buffer.from(isoDescriptor!)
          : undefined,
        xml.state === "matched",
        fatPrefix?.state === "not-fat"
          ? { state: "not-fat" }
          : readFatContainerHeader(identityBytes, archiveBytes),
        asar.finish(archiveBytes),
        fatSliceHeadersByOffset,
        mzWindowsHeaderSignature,
        mzWindowsHeaderRecord,
        kubernetesAudit.finish(archiveBytes),
      );
      return {
        ...evidence,
        ...(document === undefined
          ? {}
          : { documentFormat: document.finish(archiveBytes) }),
        ...(jvmMember && archiveBytes > MAX_JVM_CLASS_IDENTITY_BYTES
          ? { jvmClassScanLimited: true }
          : {}),
      };
    },
  };
};
