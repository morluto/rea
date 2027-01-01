import {
  DEFAULT_AR_READER_LIMITS,
  type ArReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import {
  AR_HEADER_BYTES,
  AR_MAGIC,
  arArchiveKind,
  readArMember,
  AR_BSD_SYMBOL_NAMES,
  COFF_EC_INDEX,
  ArNameTable,
  type ArMember,
  type ArMetadata,
} from "../domain/arFormat.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import {
  absoluteArtifactPathBasename,
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  malformedArtifact,
  truncatedArtifact,
  normalizeArtifactPath,
  withoutRedundantSegments,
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
      absoluteArtifactPathBasename(name) ?? withoutRedundantSegments(name),
    );
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return null;
  }
};

const AR_HEADER_WINDOW_BYTES = 16 * 1024;
const AR_HEADER_PREFETCH_GAP_BYTES = 2 * 1024;

type ArTablePrefix =
  | "start"
  | "first-linker"
  | "linker-pair"
  | "coff-names"
  | "closed";

const afterSymbolTable = (
  prefix: ArTablePrefix,
  archiveKind: "regular" | "thin",
  member: ArMember,
): ArTablePrefix | undefined => {
  const name = member.header.name;
  if (prefix === "first-linker")
    return name.kind === "symbol-table" && name.value === "/"
      ? "linker-pair"
      : undefined;
  if (prefix !== "start") return undefined;
  if (
    name.kind === "symbol-table" &&
    (name.value === "/" || name.value === "/SYM64/")
  )
    return "first-linker";
  if (
    archiveKind === "regular" &&
    (name.kind === "symbol-table" || name.kind === "bsd-inline") &&
    member.name.ok &&
    AR_BSD_SYMBOL_NAMES.has(member.name.value)
  )
    return "closed";
  return undefined;
};

type CoffIndex =
  | { readonly kind: "ec-symbols" }
  | {
      readonly kind: "xfg";
      readonly range: NonNullable<ArMetadata["coff_xfg_hash_map"]>;
    };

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
    const readBuffered = async (position: number, length: number) =>
      readFromWindow(position, length) ?? (await read(position, length));
    let unexpectedPadding = false;
    let headers = 0;
    let symbolTables = 0;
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
    let prefix: ArTablePrefix = "start";
    let coffIndex: CoffIndex | undefined;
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
      if (
        nearPreviousHeader &&
        readFromWindow(offset, AR_HEADER_BYTES) === undefined
      )
        headerWindow = {
          offset,
          bytes: await readPrefix(offset, AR_HEADER_WINDOW_BYTES),
        };
      const allowCoffIndex =
        prefix === "linker-pair" || prefix === "coff-names";
      const step = await readArMember(readBuffered, fileSize, offset, {
        archiveKind,
        allowCoffIndex,
        nameTable,
        maxNameBytes: this.limits.name_bytes,
      });
      if (!step.ok) {
        if (step.error.kind === "name-limit")
          limit("name_bytes", step.error.required);
        else if (step.error.kind === "inline-name-bounds") {
          const {
            offset: nameOffset,
            availableBytes,
            requiredBytes,
          } = step.error.range;
          if (requiredBytes <= availableBytes)
            limit("name_bytes", requiredBytes);
          else
            limitations.push(
              `Truncated ar member name at byte ${String(nameOffset)}: the header declares ${String(requiredBytes)} byte(s) of inline name, but only ${String(availableBytes)} byte(s) are available in the ${String(fileSize)}-byte file.`,
            );
        } else if (step.error.kind === "truncated-header") {
          const { range } = step.error;
          terminalFailure = truncatedArtifact(
            this.format,
            `ar member header at byte ${String(range.offset)} needs ${String(range.requiredBytes)} bytes; the file holds ${String(range.availableBytes)}.`,
            { field: "header", ...range },
          );
          limitations.push(terminalFailure.message);
        } else
          limitations.push(
            step.error.kind === "header"
              ? `Invalid or truncated ar header at byte ${String(offset)}.`
              : `Invalid or unsupported BSD ar name at byte ${String(offset)}.`,
          );
        break;
      }
      headers += 1;

      const { header, dataOffset, dataSize: memberBytes } = step.value;
      const { name, size } = header;
      const isNameTable = name.kind === "gnu-table";
      const sourcePath = step.value.name.ok ? step.value.name.value : null;

      const symbolPrefix: ArTablePrefix | undefined = afterSymbolTable(
        prefix,
        archiveKind,
        step.value,
      );
      const external =
        archiveKind === "thin" && !isNameTable && symbolPrefix === undefined;
      const storedBytes = external ? 0 : size;
      const memberEnd = offset + AR_HEADER_BYTES + storedBytes;
      if (memberEnd > fileSize) {
        const available = fileSize - (offset + AR_HEADER_BYTES);
        limitations.push(
          `Truncated ar member at byte ${String(offset)}: the header declares ${String(storedBytes)} byte(s) of member data, but only ${String(available)} byte(s) are available in the ${String(fileSize)}-byte file.`,
        );
        break;
      }
      if (isNameTable) {
        if (size > this.limits.name_table_bytes) {
          limit("name_table_bytes", size);
          break;
        }
        if (prefix === "closed" || prefix === "coff-names")
          misplacedNameTables += 1;
        prefix = prefix === "linker-pair" ? "coff-names" : "closed";
        nameTable = new ArNameTable(await read(dataOffset, size));
      } else if (name.kind === "coff-index") {
        prefix = "closed";
        coffIndex =
          name.value === COFF_EC_INDEX
            ? { kind: "ec-symbols" }
            : {
                kind: "xfg",
                range: { header_offset: offset, member_bytes: size },
              };
      } else if (symbolPrefix !== undefined) {
        if (archiveKind === "thin" && symbolPrefix === "linker-pair")
          thinSecondLinkers += 1;
        prefix = symbolPrefix;
        symbolTables += 1;
      } else {
        prefix = "closed";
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
      const next = memberEnd + (storedBytes % 2);
      if (next > fileSize) {
        limitations.push(
          `The ar member at byte ${String(offset)} is missing its final padding byte at byte ${String(memberEnd)}.`,
        );
        break;
      }
      if (!unexpectedPadding && next > memberEnd) {
        const byte = (await readBuffered(memberEnd, 1))[0];
        if (byte !== 0x0a && byte !== 0) {
          unexpectedPadding = true;
          limitations.push(
            `Unexpected ar member padding at byte ${String(memberEnd)}. The byte is outside the stored member.`,
          );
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
          !unexpectedPadding &&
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
        symbol_tables:
          symbolTables + (coffIndex?.kind === "ec-symbols" ? 1 : 0),
        ...(coffIndex?.kind === "xfg"
          ? { coff_xfg_hash_map: coffIndex.range }
          : {}),
      },
    };
  }
}
