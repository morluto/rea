import {
  artifactIntegrityClaimSchema,
  type ArtifactIntegrityClaim,
} from "../domain/artifactIntegrity.js";
import { addAbortListener } from "node:events";
import { isAborted } from "../domain/analysisErrorCore.js";
import { Readable, Transform } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { inflateSync } from "node:zlib";

import type {
  MacosPkgEntryMetadata,
  MacosPkgMetadata,
  MacosPkgRefusal,
} from "../domain/formatMetadata/macosPkgMetadata.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { hasXarMagic } from "../domain/binaryContainer.js";
import {
  MACOS_PKG_FORMAT,
  MACOS_PKG_MAX_TOC_UNCOMPRESSED_BYTES,
  XAR_HEADER_MIN_BYTES,
  XAR_MAGIC_TEXT,
  hasTruncatedXarMagicPrefix,
  XAR_VERSION,
  macosPkgCpioBudget,
  macosPkgLimitFailure,
  macosPkgMetadataBudget,
  type MacosPkgCpioBudget,
  type MacosPkgParseError,
} from "../domain/macosPkgFormat.js";
import { observedSymlinkTarget } from "../domain/symlinkTarget.js";
import {
  isXmlElementDepthLimit,
  XML_ELEMENT_DEPTH_ALLOWANCE,
} from "../domain/xmlDocument.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import { nodeCodecResult } from "../kernel/nodeCodecResult.js";
import { readArtifactFileBytes } from "./ArtifactFileRange.js";
import { ArtifactPreparation } from "./ArtifactPreparation.js";
import {
  ArtifactEntryContentUnavailable,
  ArtifactFileSource,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  artifactFormatFailure,
  assertArtifactReadActive,
  assertProducedEntry,
  copyArtifactEntry,
  malformedArtifact,
  withoutRedundantSegments,
  type ArtifactEntry,
  type ArtifactReader,
  type ArtifactReaderTraversal,
  type ArtifactTraversalOptions,
} from "../resources/index.js";
import { ownArtifactStream } from "./OwnedArtifactStream.js";
import {
  detectPayloadCompression,
  inventoryCompressedArchive,
  isInstallScriptName,
  type CpioMember,
  type PayloadCompression,
} from "./macosPkg/CpioOdc.js";
import {
  createBoundedXarInflate,
  extractedSizeLimitError,
  extractedSizeMismatchError,
  inflateXarMemberBytes,
  isXarStoredEncoding,
  isXarZlibEncoding,
  isZlibOutputLimitError,
  maxXarArchivedBytes,
} from "./macosPkg/XarInflate.js";
import {
  parseDistributionXml,
  packageInfoRecordCount,
  parsePackageInfoXml,
} from "./macosPkg/InstallerXml.js";
import { parseXarHeader } from "./macosPkg/XarHeader.js";
import { xarTocChecksumFailure } from "./macosPkg/XarTocChecksum.js";
import { xarHeapCoverage } from "./macosPkg/XarHeapCoverage.js";
import {
  heapRangeRefusal,
  parseXarTocXml,
  xarRecordCarriesData,
  type XarChecksumRecord,
  type XarTocFile,
} from "./macosPkg/XarToc.js";

type StoredEntry = ArtifactEntry & {
  readonly formatMetadata: MacosPkgEntryMetadata;
  readonly origin:
    | {
        readonly kind: "xar";
        readonly heapOffset: number;
        readonly archivedLength: number;
        readonly encoding: string;
      }
    | { readonly kind: "memory"; readonly bytes: Buffer };
};

const xarEntryMetadata = (
  file: XarTocFile,
  data: XarTocFile["data"],
): MacosPkgEntryMetadata => ({
  kind: "macos-pkg-entry",
  role: "xar-file",
  encoding: data?.encoding ?? null,
  data_offset: data?.offset ?? null,
  archived_length: data?.length ?? null,
  extracted_size: data?.size ?? null,
  archived_checksum: data?.archivedChecksum ?? null,
  extracted_checksum: data?.extractedChecksum ?? null,
  mode: file.mode,
  uid: null,
  gid: null,
  symlink_target: file.link,
});

const xarIntegrityClaim = (
  checksum: XarChecksumRecord | null,
): ArtifactIntegrityClaim | null =>
  artifactIntegrityClaimSchema.safeParse({
    algorithm: checksum?.algorithm,
    digest: checksum?.value,
  }).data ?? null;

const xarExpansionCharge = (entry: StoredEntry): number =>
  entry.origin.kind === "xar" &&
  entry.origin.archivedLength > 0 &&
  isXarZlibEncoding(entry.origin.encoding)
    ? (entry.declaredSize ?? 0)
    : 0;

const emptyMetadata = (): MacosPkgMetadata => ({
  kind: "macos-pkg",
  xar: {
    magic: XAR_MAGIC_TEXT,
    header_size: null,
    version: null,
    toc_compressed_length: null,
    toc_uncompressed_length: null,
    checksum_algorithm: null,
    checksum_algorithm_id: null,
    heap_offset: null,
    heap_length: null,
  },
  signature: {
    present: false,
    toc_signature: false,
    toc_x_signature: false,
    algorithm: null,
    certificate_count: 0,
    certificates: [],
    verification: "not_verified",
  },
  stapled_ticket: null,
  archive_kind: "unknown",
  distribution: null,
  packages: [],
  scripts: {
    present: false,
    compression: "absent",
    preinstall: false,
    postinstall: false,
    members: [],
  },
  payload: {
    present: false,
    compression: "absent",
    members: [],
  },
  bom: { present: false, path: null, size: null },
  refusals: [],
});

const cpioMetadataMembers = (members: readonly CpioMember[]) =>
  members.map((member) => ({
    name: member.name,
    kind: member.kind,
    mode: member.mode,
    uid: member.uid,
    gid: member.gid,
    size: member.size,
    symlink_target: member.symlinkTarget,
  }));

const specialMemberType = (mode: number): string => {
  switch (mode & 0o170000) {
    case 0o010000:
      return "FIFO";
    case 0o020000:
      return "character device";
    case 0o060000:
      return "block device";
    case 0o140000:
      return "socket";
    default:
      return "special file";
  }
};

const xarModeIsExecutable = (mode: number | null): boolean =>
  mode !== null && (mode & 0o111) !== 0;

const basename = (path: string): string => {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? path : path.slice(slash + 1);
};

const cpioRelativePath = (name: string): string | null => {
  const stripped = withoutRedundantSegments(name);
  return stripped === "" || stripped === "." ? null : stripped;
};

const stoppedBySharedBudget = (
  error: MacosPkgParseError,
  remainingBudget: number,
  cpioPolicy: MacosPkgCpioBudget,
): boolean =>
  error.kind === "limit" &&
  error.failure.limit.name === "macos_pkg_cpio_archive_bytes" &&
  (cpioPolicy.callerControlled ||
    remainingBudget < cpioPolicy.maxArchiveBytes) &&
  error.failure.limit.maximum === remainingBudget;

const refusalFromParse = (
  error: MacosPkgParseError,
  path: string | null,
): MacosPkgRefusal => {
  const field = error.failure.field;
  const cpioField =
    field === "cpio" ||
    field === "name" ||
    field === "filesize" ||
    field === "mode" ||
    field === "uid" ||
    field === "gid" ||
    field === "namesize";
  let code: MacosPkgRefusal["code"];
  if (error.kind === "limit") code = "oversize";
  else if (error.kind === "unsupported")
    code =
      field === "encoding" ? "unsupported-encoding" : "unsupported-compression";
  else if (field === "gzip") code = "gzip-inflate";
  else if (error.kind === "truncated") {
    if (field === "header") code = "truncated-header";
    else if (field === "toc" || field === "toc_length_compressed")
      code = "toc-past-eof";
    else if (cpioField) code = "cpio-malformed";
    else code = "heap-out-of-bounds";
  } else if (field === "extracted-size") code = "extracted-size-mismatch";
  else if (cpioField) code = "cpio-malformed";
  else if (field === "toc") code = "toc-xml";
  else code = "cpio-malformed";
  const refusal = { code, message: error.message, path };
  const { failure } = error;
  if (failure.kind !== "truncated" || failure.extent === undefined)
    return refusal;
  return {
    ...refusal,
    ...(failure.offset === undefined ? {} : { offset: failure.offset }),
    extent: failure.extent,
  };
};

const readerFailure = (error: MacosPkgParseError): ArtifactReaderFailure =>
  error.kind === "limit"
    ? new ArtifactReaderFailure("limit", error.message, {
        boundary: "capacity",
        parserLimit: error.failure.limit,
        ...(isXmlElementDepthLimit(error)
          ? { fixedAllowance: XML_ELEMENT_DEPTH_ALLOWANCE }
          : {}),
        cause: error,
      })
    : artifactFormatFailure(error.failure, { cause: error });

export class MacosPkgArtifactReader implements ArtifactReader {
  readonly format = "pkg" as const;
  readonly #scope = new ArtifactResourceScope();
  readonly #entries = new Map<string, StoredEntry>();
  readonly #refusedContent = new Map<string, string>();
  readonly #streams = new Set<Readable>();
  readonly #source: ArtifactFileSource;
  readonly #preparation = new ArtifactPreparation(
    (signal) => this.#prepare(signal),
    (signal) => this.#assertOpen(signal),
  );
  readonly #expandedBytes: number | undefined;
  #expansionBudgetBytes = 0;
  #metadata: MacosPkgMetadata = emptyMetadata();
  #coverage: ArtifactReaderTraversal = {
    status: "unknown",
    limitations: [],
  };
  #closing = false;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    expandedBytes?: number,
  ) {
    this.#expandedBytes = expandedBytes;
    this.#source = new ArtifactFileSource(
      path,
      "macOS installer package",
      admitted,
    );
  }

  formatMetadata(): MacosPkgMetadata | undefined {
    return structuredClone(this.#metadata);
  }

  async prepareContainer(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#source.bindSha256(expectedSha256, signal);
    });
  }

  async *entries(
    signal?: AbortSignal,
    options?: ArtifactTraversalOptions,
  ): AsyncIterable<ArtifactEntry> {
    await this.#scope.run(async () => {
      this.#assertOpen(signal);
      await this.#preparation.run(signal);
      await this.#source.read(signal);
    });
    this.#assertOpen(signal);
    options?.onCoverage?.({
      ...this.#coverage,
      limitations: [...this.#coverage.limitations],
    });
    let index = 0;
    for (const entry of this.#entries.values()) {
      if (index % 256 === 0) await setImmediate();
      index += 1;
      this.#assertOpen(signal);
      yield copyArtifactEntry(entry);
    }
    this.#assertOpen(signal);
  }

  async open(entry: ArtifactEntry, signal?: AbortSignal): Promise<Readable> {
    return this.#scope.run(async () => {
      this.#assertOpen(signal);
      const stored = this.#entries.get(entry.adapterKey);
      assertProducedEntry(
        entry,
        stored,
        "Installer package entry does not match its owning inventory",
      );
      if (stored.kind === "directory")
        throw new ArtifactReaderFailure(
          "unavailable",
          `Installer package directory has no file contents: ${stored.path}`,
        );
      if (stored.kind === "metadata")
        throw new ArtifactReaderFailure(
          "unavailable",
          `Installer package special file has no file contents: ${stored.path}`,
        );
      const refused = this.#refusedContent.get(stored.adapterKey);
      if (refused !== undefined)
        throw new ArtifactEntryContentUnavailable(refused, refused, {
          traversal: { status: "unknown", limitations: [refused] },
        });
      const { handle } = await this.#source.read(signal);
      this.#assertOpen(signal);
      const cancellationFailure = (reason: unknown): ArtifactReaderFailure =>
        new ArtifactReaderFailure(
          "cancelled",
          "Installer package read cancelled",
          { cause: reason },
        );
      let source: Readable;
      let decode: Transform | undefined;
      if (stored.origin.kind === "memory")
        source = Readable.from([stored.origin.bytes]);
      else if (stored.origin.archivedLength === 0) source = Readable.from([]);
      else if (isXarStoredEncoding(stored.origin.encoding))
        source = readFileHandleChunks(handle, {
          start: stored.origin.heapOffset,
          end: stored.origin.heapOffset + stored.origin.archivedLength - 1,
          signal,
          cancellationFailure,
        });
      else if (isXarZlibEncoding(stored.origin.encoding)) {
        source = readFileHandleChunks(handle, {
          start: stored.origin.heapOffset,
          end: stored.origin.heapOffset + stored.origin.archivedLength - 1,
          signal,
          cancellationFailure,
        });
        decode = createBoundedXarInflate(
          this.#expansionBudgetBytes,
          stored.path,
          stored.origin.archivedLength,
        );
      } else
        throw new ArtifactEntryContentUnavailable(
          `XAR member encoding ${stored.origin.encoding} is unsupported`,
          `XAR member encoding ${stored.origin.encoding} is unsupported; stored bytes were not decoded.`,
          {
            traversal: {
              status: "unknown",
              limitations: [
                `XAR member encoding ${stored.origin.encoding} is unsupported.`,
              ],
            },
          },
        );
      const output = this.#memberStream(stored, signal, cancellationFailure);
      ownArtifactStream(source, output, {
        scope: this.#scope,
        streams: this.#streams,
        signal,
        cancellationFailure,
        label: "macOS installer package",
        ...(decode === undefined ? {} : { decode }),
      });
      return output;
    });
  }

  async close(): Promise<void> {
    this.#closing = true;
    for (const stream of this.#streams)
      stream.destroy(
        new ArtifactReaderFailure(
          "unavailable",
          "Installer package reader closed",
        ),
      );
    await this.#scope.close();
    await this.#source.close();
    this.#entries.clear();
    this.#refusedContent.clear();
  }

  provenance(): readonly [] {
    return [];
  }

  #assertOpen(signal?: AbortSignal): void {
    assertArtifactReadActive(signal);
    if (this.#closing)
      throw new ArtifactReaderFailure(
        "unavailable",
        "Installer package reader is closed",
      );
  }

  async #prepare(signal?: AbortSignal): Promise<void> {
    this.#entries.clear();
    this.#refusedContent.clear();
    const { handle, initial } = await this.#source.read(signal);
    this.#expansionBudgetBytes = artifactExpansionBudgetBytes(
      initial.size,
      this.#expandedBytes,
    );
    const metadata = emptyMetadata();
    const extentLimitations: string[] = [];
    const finishUnknown = (message: string): void => {
      this.#metadata = metadata;
      this.#coverage = {
        status: "unknown",
        limitations: [...extentLimitations, message],
      };
    };
    const prefix = await readArtifactFileBytes(
      MACOS_PKG_FORMAT,
      handle,
      0,
      Math.min(initial.size, XAR_HEADER_MIN_BYTES),
      initial.size,
      signal,
    );
    if (
      !hasXarMagic(prefix) &&
      !hasTruncatedXarMagicPrefix(prefix, initial.size)
    )
      throw malformedArtifact(
        MACOS_PKG_FORMAT,
        "Installer package magic is not xar!",
        { field: "magic" },
      );
    metadata.xar.magic = prefix.toString("latin1", 0, XAR_MAGIC_TEXT.length);
    const parsed = parseXarHeader(prefix);
    if (!parsed.ok) {
      metadata.refusals.push(refusalFromParse(parsed.error, null));
      if (parsed.error.kind === "limit") throw readerFailure(parsed.error);
      return finishUnknown(parsed.error.message);
    }
    const header = parsed.value;
    metadata.xar = {
      magic: XAR_MAGIC_TEXT,
      header_size: header.headerSize,
      version: header.version,
      toc_compressed_length: header.tocCompressedLength,
      toc_uncompressed_length: header.tocUncompressedLength,
      checksum_algorithm: header.checksumAlgorithm,
      checksum_algorithm_id: header.checksumAlgorithmId,
      heap_offset: header.heapOffset,
      heap_length: Math.max(0, initial.size - header.heapOffset),
    };
    if (header.version !== XAR_VERSION)
      metadata.refusals.push({
        code: "header-version",
        message: `XAR header version ${String(header.version)} is not ${String(XAR_VERSION)}; remaining fields were still read`,
        path: null,
      });
    const headerEnd = Math.min(header.headerSize, initial.size);
    if (headerEnd > XAR_HEADER_MIN_BYTES) {
      const extra = await readArtifactFileBytes(
        MACOS_PKG_FORMAT,
        handle,
        XAR_HEADER_MIN_BYTES,
        headerEnd - XAR_HEADER_MIN_BYTES,
        initial.size,
        signal,
      );
      const nonzero = extra.findIndex((byte) => byte !== 0);
      if (nonzero !== -1)
        extentLimitations.push(
          `${String(extra.length)} XAR header byte(s) past the ${String(XAR_HEADER_MIN_BYTES)}-byte header contain nonzero data, the first at file offset ${String(XAR_HEADER_MIN_BYTES + nonzero)}, and were not interpreted or exposed as entries.`,
        );
    }
    if (header.headerSize > initial.size) {
      const message = `XAR header declares ${String(header.headerSize)} bytes but the file holds ${String(initial.size)}.`;
      metadata.refusals.push({
        code: "truncated-header",
        offset: 0,
        extent: {
          availableBytes: initial.size,
          requiredBytes: header.headerSize,
        },
        message,
        path: null,
      });
      return finishUnknown(message);
    }
    if (header.heapOffset > initial.size) {
      metadata.refusals.push({
        code: "toc-past-eof",
        offset: header.headerSize,
        extent: {
          availableBytes: initial.size - header.headerSize,
          requiredBytes: header.tocCompressedLength,
        },
        message: `XAR TOC compressed length ${String(header.tocCompressedLength)} extends past the ${String(initial.size)}-byte file`,
        path: null,
      });
      return finishUnknown(metadata.refusals.at(-1)!.message);
    }
    const compressedToc = await readArtifactFileBytes(
      MACOS_PKG_FORMAT,
      handle,
      header.headerSize,
      header.tocCompressedLength,
      initial.size,
      signal,
    );
    let tocXml: Buffer;
    let consumedBytes: number;
    try {
      ({ buffer: tocXml, consumedBytes } = nodeCodecResult(
        inflateSync(compressedToc, {
          info: true,
          maxOutputLength: MACOS_PKG_MAX_TOC_UNCOMPRESSED_BYTES,
        }),
      ));
    } catch (cause: unknown) {
      if (isZlibOutputLimitError(cause))
        throw readerFailure(
          macosPkgLimitFailure(
            `XAR uncompressed TOC exceeds the ${String(MACOS_PKG_MAX_TOC_UNCOMPRESSED_BYTES)}-byte allowance`,
            {
              name: "macos_pkg_toc_uncompressed_bytes",
              maximum: MACOS_PKG_MAX_TOC_UNCOMPRESSED_BYTES,
            },
            "toc",
          ),
        );
      metadata.refusals.push({
        code: "toc-inflate",
        message:
          cause instanceof Error
            ? `XAR TOC zlib inflate failed: ${cause.message}`
            : "XAR TOC zlib inflate failed",
        path: null,
      });
      return finishUnknown(metadata.refusals.at(-1)!.message);
    }
    if (consumedBytes < compressedToc.length)
      extentLimitations.push(
        `${String(compressedToc.length - consumedBytes)} byte(s) inside the declared compressed TOC extent, the first at file offset ${String(header.headerSize + consumedBytes)}, follow the TOC zlib stream and were not exposed as entries.`,
      );
    if (tocXml.length !== header.tocUncompressedLength)
      extentLimitations.push(
        `XAR toc_length_uncompressed declares ${String(header.tocUncompressedLength)} bytes but the inflated TOC is ${String(tocXml.length)} bytes.`,
      );
    const toc = parseXarTocXml(tocXml);
    if (!toc.ok) {
      if (toc.error.kind === "limit") throw readerFailure(toc.error);
      metadata.refusals.push(refusalFromParse(toc.error, null));
      return finishUnknown(toc.error.message);
    }
    const heapLength = metadata.xar.heap_length ?? 0;
    const signatures = toc.value.signatures;
    const chosen =
      signatures.find((record) => record.kind === "x-signature") ??
      signatures[0];
    metadata.signature = {
      present: signatures.length > 0,
      toc_signature: signatures.some((record) => record.kind === "signature"),
      toc_x_signature: signatures.some(
        (record) => record.kind === "x-signature",
      ),
      algorithm: chosen?.algorithm ?? null,
      certificate_count: chosen?.certificates.length ?? 0,
      certificates: (chosen?.certificates ?? []).map((cert) => ({
        subject_cn: cert.subjectCn,
        issuer_cn: cert.issuerCn,
      })),
      verification: "not_verified",
    };
    const limitations: string[] = [...extentLimitations];
    const unexposedExtents: string[] = [];
    const checksumFailure = await xarTocChecksumFailure({
      handle,
      fileSize: initial.size,
      heapOffset: header.heapOffset,
      compressedToc,
      checksum: toc.value.checksum,
      signal,
    });
    if (checksumFailure !== undefined) unexposedExtents.push(checksumFailure);
    if (metadata.signature.present)
      limitations.push(
        "XAR table of contents signature is reported and not verified.",
      );
    for (const refusal of toc.value.refusals) {
      metadata.refusals.push({
        code: "toc-xml",
        message: refusal.error.message,
        path: refusal.path,
      });
      limitations.push(refusal.error.message);
    }
    for (const [index, file] of toc.value.files.entries()) {
      if (index % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      const rangeError = heapRangeRefusal(file, heapLength, header.heapOffset);
      if (rangeError !== undefined) {
        metadata.refusals.push(refusalFromParse(rangeError, file.path));
        limitations.push(rangeError.message);
        continue;
      }
      if (!xarRecordCarriesData(file) || file.data === null) {
        const unexposed = this.#addXarDeclaration(file, index);
        if (unexposed !== undefined) unexposedExtents.push(unexposed);
      } else {
        const adapterKey = this.#addXarFile(file, index, header.heapOffset);
        if (
          adapterKey !== undefined &&
          isXarStoredEncoding(file.data.encoding) &&
          file.data.size !== file.data.length
        ) {
          const refusal = refusalFromParse(
            extractedSizeMismatchError(
              file.path,
              file.data.size,
              file.data.length,
            ),
            file.path,
          );
          metadata.refusals.push(refusal);
          this.#refusedContent.set(adapterKey, refusal.message);
        }
      }
    }
    let chargedXarBytes = 0;
    for (const entry of this.#entries.values()) {
      const charge = xarExpansionCharge(entry);
      const remaining = this.#expansionBudgetBytes - chargedXarBytes;
      if (charge > remaining) {
        const message = `${entry.path} declares ${String(charge)} expanded bytes, exceeding the ${String(remaining)} bytes remaining in the ${String(this.#expansionBudgetBytes)}-byte artifact_limits.expanded_bytes allowance.`;
        this.#refusedContent.set(entry.adapterKey, message);
        metadata.refusals.push({ code: "oversize", message, path: entry.path });
        continue;
      }
      chargedXarBytes += charge;
    }
    const heap = await xarHeapCoverage({
      handle,
      fileSize: initial.size,
      heapOffset: header.heapOffset,
      toc: toc.value,
      signal,
    });
    metadata.stapled_ticket = heap.stapledTicket;
    limitations.push(
      heap.stapledTicket === null
        ? "No stapled notarization ticket was found; an absent staple does not prove the package was not notarized."
        : "Stapled notarization ticket cryptographic validity and revocation are not checked against Apple online services.",
    );
    limitations.push(...unexposedExtents, ...heap.limitations);
    const skipped = await this.#decodeInstallerDocuments(
      handle,
      metadata,
      chargedXarBytes,
      signal,
    );
    this.#metadata = metadata;
    const unexamined =
      extentLimitations.length > 0 ||
      unexposedExtents.length > 0 ||
      heap.limitations.length > 0 ||
      this.#refusedContent.size > 0 ||
      skipped.length > 0 ||
      metadata.refusals.some((item) => item.code !== "header-version");
    this.#coverage = {
      status: unexamined ? "unknown" : "complete",
      limitations: [
        ...new Set([
          ...limitations,
          ...skipped,
          ...this.#refusedContent.values(),
          ...metadata.refusals.map((item) => item.message),
        ]),
      ],
    };
  }

  #addXarFile(
    file: XarTocFile,
    tocIndex: number,
    heapStart: number,
  ): string | undefined {
    const data = file.data;
    if (data === null) return undefined;
    const adapterKey = `pkg:xar:${String(tocIndex)}:${file.path}`;
    const executable = xarModeIsExecutable(file.mode);
    this.#entries.set(adapterKey, {
      path: file.path,
      sourcePath: file.path,
      kind: "file",
      declaredSize: data.size,
      compressedSize: data.length,
      executable,
      encrypted: false,
      byteOffset: heapStart + data.offset,
      byteLength: data.length,
      declaredIntegrity: xarIntegrityClaim(data.extractedChecksum),
      unpacked: data.encoding !== "application/octet-stream",
      limitations: [],
      adapterKey,
      formatMetadata: xarEntryMetadata(file, data),
      origin: {
        kind: "xar",
        heapOffset: heapStart + data.offset,
        archivedLength: data.length,
        encoding: data.encoding,
      },
    });
    return adapterKey;
  }

  #addXarDeclaration(file: XarTocFile, tocIndex: number): string | undefined {
    const adapterKey = `pkg:xar:${String(tocIndex)}:${file.path}`;
    const kind =
      file.type === "directory"
        ? "directory"
        : file.type === "symlink"
          ? "symlink"
          : xarRecordCarriesData(file)
            ? "file"
            : "metadata";
    const bytes =
      kind === "symlink"
        ? Buffer.from(file.link ?? "", "utf8")
        : Buffer.alloc(0);
    const linkTarget =
      kind === "symlink" && file.link !== null
        ? observedSymlinkTarget(bytes)
        : undefined;
    const sized = kind === "file" || kind === "symlink";
    const data = file.data;
    const unexposed =
      data !== null && kind !== "file" && (data.length > 0 || data.size > 0)
        ? `XAR ${file.type} record ${file.path} declares heap data at heap offset ${String(data.offset)} (archived length ${String(data.length)}, extracted size ${String(data.size)}, encoding ${data.encoding}) that is not exposed as file contents.`
        : undefined;
    this.#entries.set(adapterKey, {
      path: file.path,
      sourcePath: file.path,
      kind,
      declaredSize: sized ? bytes.length : null,
      compressedSize: data?.length ?? null,
      executable: kind !== "metadata" && xarModeIsExecutable(file.mode),
      encrypted: false,
      byteOffset: null,
      declaredIntegrity: null,
      unpacked: false,
      limitations: [
        ...(kind === "metadata"
          ? [
              `XAR ${file.type} record has no file contents and is not materialized.`,
            ]
          : []),
        ...(unexposed === undefined ? [] : [unexposed]),
      ],
      adapterKey,
      ...(linkTarget === undefined ? {} : { linkTarget }),
      formatMetadata: xarEntryMetadata(file, data),
      origin: { kind: "memory", bytes },
    });
    return unexposed;
  }

  async #decodeInstallerDocuments(
    handle: Parameters<typeof readArtifactFileBytes>[1],
    metadata: MacosPkgMetadata,
    chargedXarBytes: number,
    signal?: AbortSignal,
  ): Promise<readonly string[]> {
    const xarEntries = [...this.#entries.values()].filter(
      (entry) =>
        entry.formatMetadata.role === "xar-file" && entry.origin.kind === "xar",
    );
    const distribution = xarEntries.find(
      (entry) => entry.path === "Distribution",
    );
    const packageInfos = xarEntries.filter(
      (entry) => basename(entry.path) === "PackageInfo",
    );
    const bom = xarEntries.find((entry) => basename(entry.path) === "Bom");
    const scripts = xarEntries.filter(
      (entry) => basename(entry.path) === "Scripts",
    );
    const payloads = xarEntries.filter(
      (entry) => basename(entry.path) === "Payload",
    );
    metadata.bom =
      bom === undefined
        ? { present: false, path: null, size: null }
        : {
            present: true,
            path: bom.path,
            size: bom.declaredSize,
          };
    const metadataPolicy = macosPkgMetadataBudget(this.#expandedBytes);
    let used = chargedXarBytes;
    const metadataBudget = {
      remainingBytes: metadataPolicy.totalBytes,
      remainingRecords: metadataPolicy.maxRecords,
    };
    const refuseOversizeXml = (path: string, message: string): undefined => {
      metadata.refusals.push({ code: "oversize", message, path });
      return undefined;
    };
    const readMetadataXml = async (
      entry: StoredEntry,
    ): Promise<Buffer | undefined> => {
      if (this.#refusedContent.has(entry.adapterKey)) return undefined;
      const prepaid = xarExpansionCharge(entry);
      const remainingShared = Math.max(
        0,
        this.#expansionBudgetBytes - used + prepaid,
      );
      const effectiveRemaining = Math.min(
        metadataBudget.remainingBytes,
        remainingShared,
      );
      const limitedByShared = remainingShared < metadataBudget.remainingBytes;
      const effectiveAllowance = limitedByShared
        ? this.#expansionBudgetBytes
        : metadataPolicy.totalBytes;
      const allowanceLabel =
        limitedByShared || metadataPolicy.callerControlled
          ? "artifact_limits.expanded_bytes"
          : "default package installer metadata XML";
      if (effectiveRemaining <= 0)
        return refuseOversizeXml(
          entry.path,
          `${entry.path} exceeds the ${String(effectiveAllowance)}-byte ${allowanceLabel} allowance; raise artifact_limits.expanded_bytes to admit more installer metadata`,
        );
      const declared = entry.declaredSize;
      if (declared !== null && declared > effectiveRemaining)
        return refuseOversizeXml(
          entry.path,
          `${entry.path} declares ${String(declared)} bytes, exceeding the ${String(effectiveRemaining)} bytes remaining in the ${String(effectiveAllowance)}-byte ${allowanceLabel} allowance; raise artifact_limits.expanded_bytes to admit more installer metadata`,
        );
      const maxBytes = Math.min(
        metadataPolicy.perDocumentBytes,
        effectiveRemaining,
      );
      if (declared !== null && declared > maxBytes)
        return refuseOversizeXml(
          entry.path,
          `${entry.path} declares ${String(declared)} bytes, exceeding the ${String(maxBytes)}-byte default per-document installer metadata XML allowance; raise artifact_limits.expanded_bytes to admit larger installer metadata`,
        );
      const bytes = await this.#readXarEntry(
        handle,
        entry,
        maxBytes,
        metadata,
        "installer metadata",
        signal,
      );
      if (bytes === undefined) return undefined;
      metadataBudget.remainingBytes = Math.max(
        0,
        metadataBudget.remainingBytes - bytes.length,
      );
      used += Math.max(0, bytes.length - prepaid);
      return bytes;
    };
    if (distribution !== undefined) {
      const bytes = await readMetadataXml(distribution);
      if (bytes !== undefined) {
        const parsed = parseDistributionXml(bytes, {
          remainingRecords: metadataBudget.remainingRecords,
          maxRecords: metadataPolicy.maxRecords,
          maxXmlNodes: metadataPolicy.maxXmlNodes,
        });
        if (parsed.ok) {
          metadataBudget.remainingRecords = Math.max(
            0,
            metadataBudget.remainingRecords -
              (parsed.value.pkg_refs.length +
                parsed.value.choices.length +
                parsed.value.allowed_os_versions.length),
          );
          metadata.distribution = parsed.value;
        } else
          metadata.refusals.push(
            refusalFromParse(parsed.error, distribution.path),
          );
      }
    }
    for (const [index, pkg] of packageInfos.entries()) {
      if (index % 256 === 0) await setImmediate();
      this.#assertOpen(signal);
      if (metadataBudget.remainingRecords <= 0) {
        metadata.refusals.push({
          code: "oversize",
          message: `${pkg.path} exceeds the ${String(metadataPolicy.maxRecords)}-record package installer metadata allowance; raise artifact_limits.expanded_bytes to admit more installer metadata`,
          path: pkg.path,
        });
        continue;
      }
      const bytes = await readMetadataXml(pkg);
      if (bytes === undefined) continue;
      const parsed = parsePackageInfoXml(bytes, {
        remainingRecords: metadataBudget.remainingRecords,
        maxRecords: metadataPolicy.maxRecords,
        maxXmlNodes: metadataPolicy.maxXmlNodes,
      });
      if (!parsed.ok) {
        metadata.refusals.push(refusalFromParse(parsed.error, pkg.path));
        continue;
      }
      metadataBudget.remainingRecords = Math.max(
        0,
        metadataBudget.remainingRecords - packageInfoRecordCount(parsed.value),
      );
      metadata.packages.push({ path: pkg.path, ...parsed.value });
    }
    metadata.archive_kind =
      metadata.distribution !== null
        ? "product"
        : metadata.packages.length > 0
          ? "component"
          : "unknown";
    const cpioPolicy = macosPkgCpioBudget(this.#expandedBytes);
    const expansionState = {
      retainedMembers: 0,
      retainedPathBytes: 0,
    };
    const skipped: string[] = [];
    const expandListed = async (
      listed: readonly StoredEntry[],
      role: "scripts" | "payload",
    ): Promise<void> => {
      for (const archive of listed) {
        if (this.#refusedContent.has(archive.adapterKey)) continue;
        if (expansionState.retainedMembers >= cpioPolicy.maxMembers) {
          metadata.refusals.push({
            code: "oversize",
            message: `${archive.path} exceeds the ${String(cpioPolicy.maxMembers)}-member package cpio allowance; raise artifact_limits.expanded_bytes to admit more cpio members`,
            path: archive.path,
          });
          continue;
        }
        if (expansionState.retainedPathBytes >= cpioPolicy.maxPathBytes) {
          metadata.refusals.push({
            code: "oversize",
            message: `${archive.path} expanded member paths exceed the ${String(cpioPolicy.maxPathBytes)}-byte allowance; raise artifact_limits.expanded_bytes to admit more cpio member paths`,
            path: archive.path,
          });
          continue;
        }
        const declared = archive.declaredSize ?? 0;
        const prepaid = xarExpansionCharge(archive);
        const remaining = this.#expansionBudgetBytes - used + prepaid;
        if (declared > remaining) {
          skipped.push(archive.path);
          continue;
        }
        const charged = await this.#expandArchive(
          handle,
          archive,
          role,
          metadata,
          remaining,
          cpioPolicy,
          expansionState,
          signal,
        );
        if (charged === "over-budget") {
          skipped.push(archive.path);
          continue;
        }
        used += Math.max(declared, charged) - prepaid;
      }
    };
    if (scripts.length > 0)
      metadata.scripts = {
        present: true,
        compression: "unread",
        preinstall: false,
        postinstall: false,
        members: [],
      };
    if (payloads.length > 0)
      metadata.payload = { present: true, compression: "unread", members: [] };
    await expandListed(scripts, "scripts");
    await expandListed(payloads, "payload");
    if (skipped.length === 0) return [];
    return [
      `Did not expand Scripts/Payload for ${skipped.join(", ")} within the ${String(this.#expansionBudgetBytes)}-byte artifact_limits.expanded_bytes allowance; raise artifact_limits.expanded_bytes to expand them, as coverage of those component archives is unknown.`,
    ];
  }

  async #expandArchive(
    handle: Parameters<typeof readArtifactFileBytes>[1],
    entry: StoredEntry | undefined,
    role: "scripts" | "payload",
    metadata: MacosPkgMetadata,
    remainingBudget: number,
    cpioPolicy: MacosPkgCpioBudget,
    expansionState: { retainedMembers: number; retainedPathBytes: number },
    signal?: AbortSignal,
  ): Promise<number | "over-budget"> {
    if (entry === undefined) return 0;
    const archiveByteLimit = Math.min(
      remainingBudget,
      cpioPolicy.maxArchiveBytes,
    );
    const bytes = await this.#readXarEntry(
      handle,
      entry,
      archiveByteLimit,
      metadata,
      "Scripts/Payload archives",
      signal,
    );
    if (bytes === undefined) return 0;
    const compression = detectPayloadCompression(bytes);
    const remainingMembers =
      cpioPolicy.maxMembers - expansionState.retainedMembers;
    const parsed = inventoryCompressedArchive(
      bytes,
      archiveByteLimit,
      remainingMembers,
      cpioPolicy.maxMembers,
    );
    if (
      !parsed.ok &&
      stoppedBySharedBudget(parsed.error, remainingBudget, cpioPolicy)
    )
      return "over-budget";
    if (!parsed.ok) {
      const item = refusalFromParse(parsed.error, entry.path);
      metadata.refusals.push(item);
      this.#mergeArchiveMetadata(metadata, role, compression, []);
      return 0;
    }
    const chargedBytes = parsed.value.decodedBytes + parsed.value.aliasBytes;
    if (chargedBytes > remainingBudget) return "over-budget";
    const { members, partialFailures } = parsed.value;
    metadata.refusals.push(
      ...partialFailures.map((failure) =>
        refusalFromParse(failure, entry.path),
      ),
    );
    const entryPathBytes = Buffer.byteLength(entry.path, "utf8");
    const admittedMembers: CpioMember[] = [];
    for (const member of members) {
      const stripped = cpioRelativePath(member.name);
      if (stripped === null) {
        admittedMembers.push(member);
        continue;
      }
      const logicalBytes =
        entryPathBytes + 1 + Buffer.byteLength(stripped, "utf8");
      if (
        expansionState.retainedPathBytes + logicalBytes >
        cpioPolicy.maxPathBytes
      ) {
        metadata.refusals.push({
          code: "oversize",
          message: `${entry.path} expanded member paths exceed the ${String(cpioPolicy.maxPathBytes)}-byte allowance; raise artifact_limits.expanded_bytes to admit more cpio member paths`,
          path: entry.path,
        });
        break;
      }
      expansionState.retainedPathBytes += logicalBytes;
      admittedMembers.push(member);
    }
    expansionState.retainedMembers += admittedMembers.length;
    if (members.length > 0 || partialFailures.length === 0)
      this.#keepStoredArchive(entry, parsed.value.compression);
    this.#mergeArchiveMetadata(
      metadata,
      role,
      parsed.value.compression,
      admittedMembers,
    );
    for (const [index, member] of admittedMembers.entries()) {
      const stripped = cpioRelativePath(member.name);
      if (stripped === null) continue;
      const logical = `${entry.path}/${stripped}`;
      const adapterKey = `${entry.adapterKey}:${role}:${String(index)}:${logical}`;
      const special = member.kind === "other";
      const kind =
        member.kind === "directory"
          ? "directory"
          : member.kind === "symlink"
            ? "symlink"
            : special
              ? "metadata"
              : "file";
      const bytesForOpen = member.contents ?? Buffer.alloc(0);
      const linkTarget =
        kind === "symlink" ? observedSymlinkTarget(bytesForOpen) : undefined;
      const limitations: string[] = [];
      const unresolved = member.kind === "file" && member.contents === null;
      if (unresolved) {
        const reason = `The cpio headers do not identify the hard-link contents of ${logical}.`;
        limitations.push(reason);
        this.#refusedContent.set(adapterKey, reason);
      }
      if (role === "scripts" && isInstallScriptName(member.name))
        limitations.push("Installer script bytes are not executed.");
      if (special)
        limitations.push(
          `cpio ${specialMemberType(member.mode)} member has no file contents and is not materialized.`,
        );
      this.#entries.set(adapterKey, {
        path: logical,
        sourcePath: member.name,
        kind,
        declaredSize: unresolved ? null : member.size,
        compressedSize: null,
        executable: !special && (member.mode & 0o111) !== 0,
        encrypted: false,
        byteOffset: null,
        declaredIntegrity: null,
        unpacked: true,
        limitations,
        adapterKey,
        ...(linkTarget === undefined ? {} : { linkTarget }),
        formatMetadata: {
          kind: "macos-pkg-entry",
          role: role === "scripts" ? "scripts-member" : "payload-member",
          encoding: parsed.value.compression,
          data_offset: null,
          archived_length: null,
          extracted_size: unresolved ? null : member.size,
          archived_checksum: null,
          extracted_checksum: null,
          mode: member.mode,
          uid: member.uid,
          gid: member.gid,
          symlink_target: member.symlinkTarget,
        },
        origin: { kind: "memory", bytes: bytesForOpen },
      });
    }
    return chargedBytes;
  }

  #keepStoredArchive(
    entry: StoredEntry,
    compression: PayloadCompression,
  ): void {
    const base = `${entry.path}${compression === "gzip-cpio-odc" ? ".cpio.gz" : ".cpio"}`;
    const taken = new Set([...this.#entries.values()].map((item) => item.path));
    let path = base;
    for (let suffix = 2; taken.has(path); suffix += 1)
      path = `${base}.${String(suffix)}`;
    this.#entries.set(entry.adapterKey, { ...entry, path });
  }

  #mergeArchiveMetadata(
    metadata: MacosPkgMetadata,
    role: "scripts" | "payload",
    compression: PayloadCompression,
    admittedMembers: readonly CpioMember[],
  ): void {
    const current = metadata[role];
    const archive = {
      present: true,
      compression:
        current.members.length > 0 ? current.compression : compression,
    };
    const members = [
      ...current.members,
      ...cpioMetadataMembers(admittedMembers),
    ];
    if (role === "scripts") {
      const names = admittedMembers.map((member) => basename(member.name));
      metadata.scripts = {
        ...archive,
        preinstall: metadata.scripts.preinstall || names.includes("preinstall"),
        postinstall:
          metadata.scripts.postinstall || names.includes("postinstall"),
        members,
      };
    } else metadata.payload = { ...archive, members };
  }

  async #readXarEntry(
    handle: Parameters<typeof readArtifactFileBytes>[1],
    entry: StoredEntry,
    maxBytes: number,
    metadata: MacosPkgMetadata,
    larger: "installer metadata" | "Scripts/Payload archives",
    signal?: AbortSignal,
  ): Promise<Buffer | undefined> {
    if (
      entry.origin.kind !== "xar" ||
      this.#refusedContent.has(entry.adapterKey)
    )
      return undefined;
    const recordRefusal = (refusal: MacosPkgRefusal): void => {
      metadata.refusals.push(
        refusal.code === "oversize"
          ? {
              ...refusal,
              message: `${refusal.message}; raise artifact_limits.expanded_bytes to admit larger ${larger}`,
            }
          : refusal,
      );
    };
    const declared = entry.declaredSize;
    if (declared !== null && declared > maxBytes) {
      recordRefusal(
        refusalFromParse(
          extractedSizeLimitError(entry.path, declared, maxBytes),
          entry.path,
        ),
      );
      return undefined;
    }
    const { encoding, archivedLength, heapOffset } = entry.origin;
    const supported =
      isXarStoredEncoding(encoding) || isXarZlibEncoding(encoding);
    if (supported && archivedLength > maxXarArchivedBytes(encoding, maxBytes)) {
      recordRefusal({
        code: "oversize",
        message: `${entry.path} exceeds the ${String(maxBytes)}-byte decode allowance`,
        path: entry.path,
      });
      return undefined;
    }
    // An unsupported encoding is refused by inflateXarMemberBytes; never read its range.
    const archived = supported
      ? await readArtifactFileBytes(
          MACOS_PKG_FORMAT,
          handle,
          heapOffset,
          archivedLength,
          heapOffset + archivedLength,
          signal,
        )
      : Buffer.alloc(0);
    const decoded = inflateXarMemberBytes(
      archived,
      encoding,
      maxBytes,
      entry.path,
    );
    if (!decoded.ok) {
      const refusal = refusalFromParse(decoded.error, entry.path);
      recordRefusal(refusal);
      if (decoded.error.kind !== "limit")
        this.#refusedContent.set(entry.adapterKey, refusal.message);
      return undefined;
    }
    if (declared !== null && declared !== decoded.value.length) {
      const refusal = refusalFromParse(
        extractedSizeMismatchError(entry.path, declared, decoded.value.length),
        entry.path,
      );
      recordRefusal(refusal);
      this.#refusedContent.set(entry.adapterKey, refusal.message);
      return undefined;
    }
    return decoded.value;
  }

  #memberStream(
    entry: StoredEntry,
    signal: AbortSignal | undefined,
    cancellationFailure: (reason: unknown) => Error,
  ): Transform {
    let bytes = 0;
    let validating = false;
    const expected =
      entry.origin.kind === "memory"
        ? entry.origin.bytes.length
        : entry.declaredSize;
    const mismatch = (declared: number, coverage: "complete" | "partial") =>
      artifactFormatFailure(
        extractedSizeMismatchError(
          entry.path,
          declared,
          coverage === "complete" ? bytes : { lowerBound: bytes },
        ).failure,
      );
    const check = async (): Promise<void> => {
      if (expected !== null && bytes !== expected)
        throw mismatch(expected, "complete");
      await this.#source.read(signal);
    };
    const output = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (expected !== null && bytes > expected) {
          callback(mismatch(expected, "partial"));
          return;
        }
        callback(null, chunk);
      },
      flush(callback) {
        validating = true;
        void check().then(
          () => callback(),
          (cause: unknown) =>
            callback(
              cause instanceof Error
                ? cause
                : new Error("Installer package read failed", { cause }),
            ),
        );
      },
    });
    // Retained bytes involve no descriptor I/O, so a paused consumer must not
    // hold cancellation until production finishes. Final validation, once
    // started, still owns failure precedence.
    if (entry.origin.kind === "memory" && signal !== undefined) {
      const onAbort = (): void => {
        if (!validating && !output.destroyed)
          output.destroy(cancellationFailure(signal.reason));
      };
      if (isAborted(signal)) onAbort();
      else {
        const subscription = addAbortListener(signal, onAbort);
        output.once("close", () => subscription[Symbol.dispose]());
      }
    }
    return output;
  }
}
