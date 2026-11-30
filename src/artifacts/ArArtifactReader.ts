import {
  AR_HEADER_BYTES,
  AR_MAGIC,
  arArchiveKind,
  readArHeader,
  type ArMetadata,
} from "../domain/arFormat.js";
import { decodeUtf8PreservingBomOrNull } from "../domain/strictUtf8.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  ArtifactReaderFailure,
  malformedArtifact,
  normalizeArtifactPath,
  withoutCurrentDirectoryPrefix,
  type ArtifactEntry,
} from "../resources/index.js";
import {
  createBoundedArtifactRead,
  readArtifactFileBytes,
} from "./ArtifactFileRange.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";

// The directory is retained for entry opens. Bound both its row count and
// copied name bytes, including repeated references to the same long name.
const MAX_HEADERS = 65_536;
const MAX_NAME_BYTES = 4096;
const MAX_NAME_TABLE_BYTES = 4 * 1024 * 1024;
const MAX_RETAINED_NAME_BYTES = 8 * 1024 * 1024;
const SYMBOL_NAMES = new Set([
  "/",
  "/SYM64/",
  "__.SYMDEF",
  "__.SYMDEF SORTED",
  "__.SYMDEF_64",
  "__.SYMDEF_64 SORTED",
]);

const cleanName = (bytes: Buffer): string | null =>
  decodeUtf8PreservingBomOrNull(
    bytes.subarray(0, bytes.indexOf(0) < 0 ? bytes.length : bytes.indexOf(0)),
  );

const gnuName = (table: Buffer | undefined, offset: number): string | null => {
  if (
    table === undefined ||
    offset >= table.length ||
    (offset > 0 && table[offset - 1] !== 0x0a)
  )
    return null;
  const window = table.subarray(offset, offset + MAX_NAME_BYTES + 2);
  const end = window.indexOf(0x0a);
  if (end < 1 || end > MAX_NAME_BYTES + 1 || window[end - 1] !== 0x2f)
    return null;
  return cleanName(window.subarray(0, end - 1));
};

const logicalMemberPath = (name: string): string | null => {
  try {
    return normalizeArtifactPath(withoutCurrentDirectoryPrefix(name));
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

export class ArArtifactReader extends PositionalArtifactReader<
  ArMetadata,
  ArtifactEntry
> {
  override readonly format = "ar" as const;

  constructor(path: string, admitted?: StableRegularFileDescriptor) {
    super(path, "Unix ar archive", admitted);
  }

  formatMetadata(): ArMetadata | undefined {
    const metadata = this.preparedFormatMetadata;
    return metadata === undefined ? undefined : { ...metadata };
  }

  protected override async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<ArMetadata, ArtifactEntry>> {
    const { handle, initial } = await this.verifyCarrier(signal);
    const readPrefix = createBoundedArtifactRead(
      this.format,
      handle,
      initial.size,
      signal,
    );
    const archiveKind = arArchiveKind(await readPrefix(0, AR_MAGIC.length));
    if (archiveKind === undefined)
      throw malformedArtifact(this.format, "Invalid Unix ar signature");

    const read = (offset: number, length: number): Promise<Buffer> =>
      readArtifactFileBytes(
        this.format,
        handle,
        offset,
        length,
        initial.size,
        signal,
      );
    const entries: ArtifactEntry[] = [];
    const limitations: string[] = [];
    let offset = AR_MAGIC.length;
    let headers = 0;
    let symbolTables = 0;
    let retainedNameBytes = 0;
    let unsafeNames = 0;
    let nameTable: Buffer | undefined;
    if (archiveKind === "thin")
      limitations.push(
        "Thin ar members are external references. Their contents were not opened.",
      );

    while (offset < initial.size) {
      this.assertOpen(signal);
      if (headers === MAX_HEADERS) {
        limitations.push(
          "The ar header count exceeds the inventory allowance.",
        );
        break;
      }
      const bytes = await readPrefix(offset, AR_HEADER_BYTES);
      const header = readArHeader(bytes);
      if (header === undefined) {
        limitations.push(
          `Invalid or truncated ar header at byte ${String(offset)}.`,
        );
        break;
      }
      headers += 1;

      const { name, size } = header;
      const isNameTable = name === "//";
      const inlineName = /^#1\/(\d+)$/u.exec(name);
      const lookupName = /^\/(\d+)$/u.exec(name);
      let dataOffset = offset + AR_HEADER_BYTES;
      let memberBytes = size;
      let sourcePath: string | null;
      if (inlineName !== null) {
        const nameBytes = Number(inlineName[1]);
        if (
          archiveKind === "thin" ||
          nameBytes > Math.min(MAX_NAME_BYTES, size, initial.size - dataOffset)
        ) {
          limitations.push(
            `Invalid or unsupported BSD ar name at byte ${String(offset)}.`,
          );
          break;
        }
        sourcePath = cleanName(await read(dataOffset, nameBytes));
        dataOffset += nameBytes;
        memberBytes -= nameBytes;
      } else if (lookupName !== null) {
        sourcePath = gnuName(nameTable, Number(lookupName[1]));
      } else {
        sourcePath = SYMBOL_NAMES.has(name)
          ? name
          : decodeUtf8PreservingBomOrNull(
              Buffer.from(name.replace(/\/$/u, ""), "latin1"),
            );
      }

      const isSymbolTable = sourcePath !== null && SYMBOL_NAMES.has(sourcePath);
      const external = archiveKind === "thin" && !isNameTable && !isSymbolTable;
      const storedBytes = external ? 0 : size;
      const next = offset + AR_HEADER_BYTES + storedBytes + (storedBytes % 2);
      if (next > initial.size) {
        limitations.push(`Truncated ar member at byte ${String(offset)}.`);
        break;
      }
      if (isNameTable) {
        if (size > MAX_NAME_TABLE_BYTES) {
          limitations.push(
            "The GNU ar name table exceeds the inventory allowance.",
          );
          break;
        }
        nameTable = await read(dataOffset, size);
      } else if (isSymbolTable) {
        symbolTables += 1;
      } else {
        const path =
          sourcePath === null
            ? null
            : external
              ? `external/${String(headers)}`
              : logicalMemberPath(sourcePath);
        if (sourcePath === null || path === null) {
          unsafeNames += 1;
        } else {
          retainedNameBytes +=
            Buffer.byteLength(sourcePath) + Buffer.byteLength(path);
          if (retainedNameBytes > MAX_RETAINED_NAME_BYTES) {
            limitations.push(
              "The ar member names exceed the retained inventory allowance.",
            );
            break;
          }
          entries.push({
            path,
            kind: external ? "metadata" : "file",
            declaredSize: external ? null : memberBytes,
            compressedSize: null,
            executable: header.mode !== null && (header.mode & 0o111) !== 0,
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
            },
          });
        }
      }
      offset = next;
    }
    if (unsafeNames > 0)
      limitations.push(
        `${String(unsafeNames)} ar member name(s) could not be decoded or represented as safe paths.`,
      );

    return {
      entries,
      coverage: {
        status:
          offset === initial.size && unsafeNames === 0 ? "complete" : "unknown",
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
