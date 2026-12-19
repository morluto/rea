import {
  DEFAULT_AR_READER_LIMITS,
  type ArReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import {
  AR_HEADER_BYTES,
  AR_MAGIC,
  arArchiveKind,
  readArHeader,
  AR_BSD_SYMBOL_NAMES,
  COFF_EC_INDEX,
  arInlineName,
  ArNameTable,
  type ArMetadata,
} from "../domain/arFormat.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  absoluteArtifactPathBasename,
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
  truncatedArtifact,
  normalizeArtifactPath,
  withoutCurrentDirectoryPrefix,
  type ArtifactEntry,
} from "../resources/index.js";
import {
  createBoundedArtifactRead,
  createExactArtifactRead,
} from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

const logicalMemberPath = (name: string): string | null => {
  try {
    return normalizeArtifactPath(
      absoluteArtifactPathBasename(name) ?? withoutCurrentDirectoryPrefix(name),
    );
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

const AR_HEADER_WINDOW_BYTES = 16 * 1024;
const AR_HEADER_PREFETCH_GAP_BYTES = 2 * 1024;

export class ArArtifactReader extends PositionalArtifactReader<
  ArMetadata,
  ArtifactEntry
> {
  override readonly format = "ar" as const;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor,
    private readonly limits: ArReaderLimits = DEFAULT_AR_READER_LIMITS,
  ) {
    super(path, "Unix ar archive", admitted);
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<ArMetadata, ArtifactEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const fileSize = initial.size;
    const readPrefix = createBoundedArtifactRead(
      this.format,
      handle,
      fileSize,
      signal,
    );
    const archiveKind = arArchiveKind(await readPrefix(0, AR_MAGIC.length));
    if (archiveKind === undefined)
      throw malformedArtifact(this.format, "Invalid Unix ar signature");

    const read = createExactArtifactRead(this.format, handle, fileSize, signal);
    const entries: ArtifactEntry[] = [];
    const limitations: string[] = [];
    let offset = AR_MAGIC.length;
    let nearPreviousHeader = false;
    let headerWindow:
      | { readonly offset: number; readonly bytes: Buffer }
      | undefined;
    const readFromWindow = (
      position: number,
      length: number,
    ): Buffer | undefined => {
      if (headerWindow === undefined) return undefined;
      const start = position - headerWindow.offset;
      return start >= 0 && length <= headerWindow.bytes.length - start
        ? headerWindow.bytes.subarray(start, start + length)
        : undefined;
    };
    let headers = 0;
    let symbolTables = 0;
    let leadingCoffLinkerMembers = 0;
    const retainedNames = new Budget(this.limits.retained_name_bytes);
    let terminalFailure: ArtifactReaderFailure | undefined;
    const limit = (field: keyof ArReaderLimits, required: number) => {
      terminalFailure = artifactReaderLimitFailure(
        `artifact_limits.ar.${field}`,
        this.limits[field],
        field === "header_count" ? "count" : "bytes",
        required,
      );
      limitations.push(terminalFailure.message);
    };
    let unsafeNames = 0;
    let absoluteNames = 0;
    let misplacedNameTables = 0;
    let thinSecondLinkers = 0;
    let seenOrdinaryMember = false;
    let firstSymbolName: string | undefined;
    let seenEcIndex = false;
    let nameTable: ArNameTable | undefined;
    if (archiveKind === "thin")
      limitations.push(
        "Thin ar members are external references. Their contents were not opened.",
      );

    while (offset < fileSize) {
      this.assertOpen(signal);
      if (headers === this.limits.header_count) {
        limit("header_count", headers + 1);
        break;
      }
      if (fileSize - offset < AR_HEADER_BYTES) {
        terminalFailure = truncatedArtifact(
          this.format,
          `ar member header at byte ${String(offset)} needs ${String(AR_HEADER_BYTES)} bytes; the file holds ${String(fileSize - offset)}.`,
          {
            offset,
            field: "header",
            availableBytes: fileSize - offset,
            requiredBytes: AR_HEADER_BYTES,
          },
        );
        limitations.push(terminalFailure.message);
        break;
      }
      let bytes = readFromWindow(offset, AR_HEADER_BYTES);
      if (bytes === undefined) {
        if (nearPreviousHeader) {
          const window = await readPrefix(offset, AR_HEADER_WINDOW_BYTES);
          headerWindow = { offset, bytes: window };
          bytes = window.subarray(0, AR_HEADER_BYTES);
        } else {
          bytes = await readPrefix(offset, AR_HEADER_BYTES);
        }
      }
      const allowCoffEcIndex =
        archiveKind === "regular" &&
        leadingCoffLinkerMembers === 2 &&
        (headers === 2 || (headers === 3 && nameTable !== undefined));
      const parsed = readArHeader(bytes, archiveKind, allowCoffEcIndex);
      if (!parsed.ok) {
        limitations.push(
          `Invalid or truncated ar header at byte ${String(offset)}.`,
        );
        break;
      }
      headers += 1;

      const header = parsed.value;
      const { name, size } = header;
      const isNameTable = name.kind === "gnu-table";
      let dataOffset = offset + AR_HEADER_BYTES;
      let memberBytes = size;
      let sourcePath: string | null;
      if (name.kind === "bsd-inline") {
        const nameBytes = name.length;
        if (
          archiveKind === "thin" ||
          nameBytes > Math.min(size, fileSize - dataOffset)
        ) {
          limitations.push(
            `Invalid or unsupported BSD ar name at byte ${String(offset)}.`,
          );
          break;
        }
        if (nameBytes > this.limits.name_bytes) {
          limit("name_bytes", nameBytes);
          break;
        }
        const raw = arInlineName(
          readFromWindow(dataOffset, nameBytes) ??
            (await read(dataOffset, nameBytes)),
        );
        sourcePath = raw === null ? null : decodeUtf8PreservingBomOrNull(raw);
        dataOffset += nameBytes;
        memberBytes -= nameBytes;
      } else if (name.kind === "gnu-reference") {
        const resolved =
          nameTable === undefined
            ? undefined
            : nameTable.resolve(name.offset, this.limits.name_bytes);
        if (
          resolved !== undefined &&
          !resolved.ok &&
          resolved.error.kind === "limit"
        ) {
          limit("name_bytes", resolved.error.required);
          break;
        }
        sourcePath = resolved?.ok
          ? decodeUtf8PreservingBomOrNull(resolved.value)
          : null;
      } else {
        sourcePath =
          name.kind === "gnu-table"
            ? "//"
            : decodeUtf8PreservingBomOrNull(Buffer.from(name.value, "latin1"));
      }
      if (sourcePath?.includes("\0")) sourcePath = null;

      const symbolName =
        name.kind === "symbol-table"
          ? name.value
          : name.kind === "bsd-inline" &&
              sourcePath !== null &&
              AR_BSD_SYMBOL_NAMES.has(sourcePath)
            ? sourcePath
            : undefined;
      const isSymbolTable =
        symbolName !== undefined &&
        !(archiveKind === "thin" && AR_BSD_SYMBOL_NAMES.has(symbolName)) &&
        !seenOrdinaryMember &&
        (symbolName === COFF_EC_INDEX ||
          (nameTable === undefined &&
            (symbolTables === 0 ||
              (symbolTables === 1 &&
                symbolName === "/" &&
                (firstSymbolName === "/" || firstSymbolName === "/SYM64/")))));
      const external = archiveKind === "thin" && !isNameTable && !isSymbolTable;
      const storedBytes = external ? 0 : size;
      const next = offset + AR_HEADER_BYTES + storedBytes + (storedBytes % 2);
      if (next > fileSize) {
        limitations.push(`Truncated ar member at byte ${String(offset)}.`);
        break;
      }
      if (isNameTable) {
        if (size > this.limits.name_table_bytes) {
          limit("name_table_bytes", size);
          break;
        }
        if (
          seenOrdinaryMember ||
          seenEcIndex ||
          nameTable !== undefined ||
          (firstSymbolName !== undefined &&
            AR_BSD_SYMBOL_NAMES.has(firstSymbolName))
        )
          misplacedNameTables += 1;
        nameTable = new ArNameTable(await read(dataOffset, size));
      } else if (isSymbolTable) {
        if (archiveKind === "thin" && symbolTables === 1)
          thinSecondLinkers += 1;
        if (symbolName === COFF_EC_INDEX) seenEcIndex = true;
        firstSymbolName ??= symbolName;
        symbolTables += 1;
        if (
          headers <= 2 &&
          name.kind === "symbol-table" &&
          (name.value === "/" || (headers === 1 && name.value === "/SYM64/"))
        )
          leadingCoffLinkerMembers += 1;
      } else {
        seenOrdinaryMember = true;
        const path =
          sourcePath === null
            ? null
            : external
              ? `external/${String(headers)}`
              : logicalMemberPath(sourcePath);
        if (sourcePath === null || path === null) {
          unsafeNames += 1;
        } else {
          if (
            !external &&
            absoluteArtifactPathBasename(sourcePath) !== undefined
          )
            absoluteNames += 1;
          const nameBytes =
            Buffer.byteLength(sourcePath) + Buffer.byteLength(path);
          if (!retainedNames.tryCharge(nameBytes)) {
            limit("retained_name_bytes", retainedNames.used + nameBytes);
            break;
          }
          entries.push({
            path,
            kind: external ? "metadata" : "file",
            declaredSize: external ? null : memberBytes,
            compressedSize: null,
            executable:
              header.mode === null ? null : (header.mode & 0o111) !== 0,
            encrypted: false,
            byteOffset: external ? null : dataOffset,
            declaredIntegrity: null,
            unpacked: false,
            limitations: [],
            adapterKey: `ar:${String(offset)}`,
            formatMetadata: {
              kind: "ar-entry",
              source_path: sourcePath,
              header_offset: offset,
              member_bytes: memberBytes,
              mode: header.mode,
              uid: header.uid,
              gid: header.gid,
              mtime: header.mtime,
              external,
              ...(name.kind === "gnu-reference" &&
              name.nestedOffset !== undefined
                ? { nested_member_offset: name.nestedOffset }
                : {}),
            },
          });
        }
      }
      nearPreviousHeader = next - offset <= AR_HEADER_PREFETCH_GAP_BYTES;
      offset = next;
    }
    if (absoluteNames > 0)
      limitations.push(
        `${String(absoluteNames)} ar member name(s) are absolute paths; each logical path keeps the last path component and each occurrence's source_path keeps the recorded name.`,
      );
    if (unsafeNames > 0)
      limitations.push(
        `${String(unsafeNames)} ar member name(s) could not be decoded or represented as safe paths.`,
      );
    if (misplacedNameTables > 0)
      limitations.push(
        `${String(misplacedNameTables)} ar name table(s) appear outside the leading table sequence; their bytes were available for name resolution but not inventoried as members.`,
      );
    if (thinSecondLinkers > 0)
      limitations.push(
        `${String(thinSecondLinkers)} second ar linker member(s) in a thin archive were treated as stored symbol tables; thin archives define one stored index, so following member offsets are uncertain.`,
      );

    return {
      entries,
      ...(terminalFailure === undefined ? {} : { terminalFailure }),
      coverage: {
        status:
          offset === fileSize &&
          unsafeNames === 0 &&
          misplacedNameTables === 0 &&
          thinSecondLinkers === 0
            ? "complete"
            : "unknown",
        limitations,
      },
      formatMetadata: {
        kind: "ar",
        archive_kind: archiveKind,
        symbol_tables: symbolTables,
      },
    };
  }
}
