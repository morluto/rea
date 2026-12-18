import type { FileHandle } from "node:fs/promises";
import { readPyInstallerBytes } from "./PyInstallerBytes.js";

import { BinaryReader } from "../../domain/binaryContainer.js";
import { err, ok, type Result } from "../../domain/result.js";
import {
  pyInstallerFailure,
  pyInstallerLayoutFailure,
  type PyInstallerFailure,
} from "./PyInstallerFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../../domain/strictUtf8.js";
import type { UnaccountedBytes } from "../../domain/unaccountedBytes.js";

const PYINSTALLER_COOKIE_MAGIC = Buffer.from("MEI\x0c\x0b\x0a\x0b\x0e");

export const PYINSTALLER_COOKIE_V21_BYTES = 88;

export const PYINSTALLER_COOKIE_V20_BYTES = 24;

export const PYINSTALLER_COOKIE_SEARCH_BYTES = 16 * 1024 * 1024;

const MAX_TOC_BYTES = 32 * 1024 * 1024;
const MAX_TOC_ENTRIES = 100_000;
const TOC_HEADER_BYTES = 18;

export interface PyInstallerCookie {
  readonly layout: "2.0" | "2.1";
  readonly archiveStart: number;
  readonly packageLength: number;
  readonly tocOffset: number;
  readonly tocLength: number;
  readonly pythonVersion: number;
  readonly pythonLibrary: string | null;
  readonly cookieOffset: number;
}

type CArchiveEntryRole =
  | "script"
  | "module"
  | "package"
  | "runtime-option"
  | "dependency"
  | "symlink"
  | "binary"
  | "pyz"
  | "other";

const CARCHIVE_ENTRY_ROLES: ReadonlyMap<string, CArchiveEntryRole> = new Map([
  ["s", "script"],
  ["m", "module"],
  ["M", "package"],
  ["o", "runtime-option"],
  ["d", "dependency"],
  ["n", "symlink"],
  ["b", "binary"],
  ["z", "pyz"],
]);

export interface CArchiveEntry {
  readonly index: number;
  readonly tocRecordOffset: number;
  readonly tocRecordLength: number;
  readonly name: string;
  readonly typeCode: string;
  readonly role: CArchiveEntryRole;
  readonly offset: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly compressionFlag: 0 | 1;
}

export interface CArchiveToc {
  readonly entries: readonly CArchiveEntry[];
  readonly gaps: UnaccountedBytes;
}

export const isCArchiveDeclaration = (entry: CArchiveEntry): boolean =>
  entry.role === "runtime-option" || entry.role === "dependency";

export const isCArchivePythonModule = (entry: CArchiveEntry): boolean =>
  entry.role === "module" || entry.role === "package";

export type PyInstallerCookieObservation =
  | { readonly state: "absent" }
  | {
      readonly state: "rejected-candidates";
      readonly failure: PyInstallerFailure;
    }
  | { readonly state: "located"; readonly cookie: PyInstallerCookie };

export const observePyInstallerCookie = async (
  handle: FileHandle,
  fileSize: number,
  signal?: AbortSignal,
  tailBytes?: number,
): Promise<Result<PyInstallerCookieObservation, PyInstallerFailure>> => {
  if (
    !Number.isSafeInteger(fileSize) ||
    fileSize < PYINSTALLER_COOKIE_V20_BYTES
  )
    return ok({ state: "absent" });
  const tailSize = Math.min(
    fileSize,
    PYINSTALLER_COOKIE_SEARCH_BYTES,
    tailBytes ?? PYINSTALLER_COOKIE_SEARCH_BYTES,
  );
  const read = await readPyInstallerBytes(handle, {
    measuredEnd: fileSize,
    position: fileSize - tailSize,
    length: tailSize,
    label: "CArchive tail",
    signal,
  });
  if (!read.ok) return read;
  const observed = read.value;
  let failure: PyInstallerFailure | undefined;
  let from = observed.length;
  while (from >= PYINSTALLER_COOKIE_MAGIC.length) {
    const relative = observed
      .subarray(0, from)
      .lastIndexOf(PYINSTALLER_COOKIE_MAGIC);
    if (relative < 0) break;
    const cookieOffset = fileSize - tailSize + relative;
    const parsed = parseCookieAt(observed, relative, cookieOffset, fileSize);
    if (parsed.ok) return ok({ state: "located", cookie: parsed.value });
    failure = parsed.error;
    from = relative;
  }
  return ok(
    failure === undefined
      ? { state: "absent" }
      : { state: "rejected-candidates", failure },
  );
};

export const readCArchiveToc = async (
  handle: FileHandle,
  cookie: PyInstallerCookie,
  signal?: AbortSignal,
  measuredEnd?: number,
): Promise<Result<CArchiveToc, PyInstallerFailure>> => {
  if (cookie.tocLength > MAX_TOC_BYTES)
    return err(
      pyInstallerFailure(
        "limit",
        "CArchive table of contents exceeds its bound",
      ),
    );
  const position = cookie.archiveStart + cookie.tocOffset;
  const read = await readPyInstallerBytes(handle, {
    ...(measuredEnd === undefined ? {} : { measuredEnd }),
    position,
    length: cookie.tocLength,
    label: "CArchive table of contents",
    signal,
  });
  if (!read.ok) return read;
  const parsed = parseCArchiveToc(read.value);
  if (!parsed.ok) return parsed;
  const gaps = measureCArchiveMembers(parsed.value, cookie.tocOffset);
  return gaps.ok ? ok({ entries: parsed.value, gaps: gaps.value }) : gaps;
};

export const parseCArchiveToc = (
  bytes: Buffer,
): Result<readonly CArchiveEntry[], PyInstallerFailure> => {
  const reader = new BinaryReader(bytes, false, "pyinstaller");
  const entries: CArchiveEntry[] = [];
  let offset = 0;
  const malformedEntry = (message: string): Result<never, PyInstallerFailure> =>
    err(
      pyInstallerFailure(
        "malformed",
        `CArchive table index ${String(entries.length)} at TOC offset ${String(offset)}: ${message}`,
      ),
    );
  while (offset < bytes.length) {
    if (offset + TOC_HEADER_BYTES > bytes.length)
      return malformedEntry("CArchive table of contents entry is truncated");
    const entryLength = reader.u32(offset);
    if (entryLength < TOC_HEADER_BYTES || offset + entryLength > bytes.length)
      return malformedEntry(
        "CArchive table of contents entry extends outside the table",
      );
    if (entries.length >= MAX_TOC_ENTRIES)
      return err(
        pyInstallerFailure(
          "limit",
          "CArchive table of contents exceeds its entry bound",
        ),
      );
    const nameBytes = bytes.subarray(
      offset + TOC_HEADER_BYTES,
      offset + entryLength,
    );
    const name = decodeCArchiveName(nameBytes, "entry name");
    if (!name.ok) return malformedEntry(name.error.message);
    const compressionFlag = bytes[offset + 16] ?? 0;
    if (compressionFlag !== 0 && compressionFlag !== 1)
      return malformedEntry(
        `CArchive compression flag ${String(compressionFlag)} is not stored or zlib`,
      );
    const typeCode = bytes[offset + 17] ?? 0;
    if (typeCode < 0x20 || typeCode > 0x7e)
      return malformedEntry("CArchive type code is not a printable character");
    const sourceTypeCode = String.fromCharCode(typeCode);
    entries.push({
      index: entries.length,
      tocRecordOffset: offset,
      tocRecordLength: entryLength,
      name: name.value,
      typeCode: sourceTypeCode,
      role: CARCHIVE_ENTRY_ROLES.get(sourceTypeCode) ?? "other",
      offset: reader.u32(offset + 4),
      compressedSize: reader.u32(offset + 8),
      uncompressedSize: reader.u32(offset + 12),
      compressionFlag,
    });
    offset += entryLength;
  }
  return ok(entries);
};

const parseCookieAt = (
  tail: Buffer,
  relative: number,
  cookieOffset: number,
  fileSize: number,
): Result<PyInstallerCookie, PyInstallerFailure> => {
  const modern = parseCookie(tail, relative, cookieOffset, fileSize, "2.1");
  if (modern.ok) return modern;
  const legacy = parseCookie(tail, relative, cookieOffset, fileSize, "2.0");
  return legacy.ok ? legacy : modern;
};

const parseCookie = (
  tail: Buffer,
  relative: number,
  cookieOffset: number,
  fileSize: number,
  layout: "2.0" | "2.1",
): Result<PyInstallerCookie, PyInstallerFailure> => {
  const cookieBytes =
    layout === "2.1"
      ? PYINSTALLER_COOKIE_V21_BYTES
      : PYINSTALLER_COOKIE_V20_BYTES;
  if (relative + cookieBytes > tail.length)
    return err(
      pyInstallerFailure(
        "malformed",
        "CArchive cookie extends past the end of the file",
      ),
    );
  const view = tail.subarray(relative, relative + cookieBytes);
  const reader = new BinaryReader(view, false, "pyinstaller");
  const packageLength = reader.u32(8);
  const tocOffset = reader.u32(12);
  const tocLength = reader.u32(16);
  const pythonVersion = reader.u32(20);
  if (packageLength !== tocOffset + tocLength + cookieBytes)
    return err(
      pyInstallerFailure(
        "malformed",
        "CArchive cookie does not describe a table of contents inside the package",
      ),
    );
  const archiveStart = cookieOffset + cookieBytes - packageLength;
  if (archiveStart < 0 || archiveStart + packageLength > fileSize)
    return err(
      pyInstallerFailure(
        "malformed",
        "CArchive cookie range is outside the file",
      ),
    );
  const library =
    layout === "2.1"
      ? decodeCArchiveName(view.subarray(24, 88), "Python library name")
      : ok(null);
  if (!library.ok) return library;
  return ok({
    layout,
    archiveStart,
    packageLength,
    tocOffset,
    tocLength,
    pythonVersion,
    pythonLibrary: library.value === "" ? null : library.value,
    cookieOffset,
  });
};

const decodeCArchiveName = (
  bytes: Buffer,
  field: "entry name" | "Python library name",
): Result<string, PyInstallerFailure> => {
  const entry = field === "entry name";
  const end = bytes.indexOf(0);
  if (
    (end < 0 && entry) ||
    (end >= 0 && bytes.subarray(end + 1).some((byte) => byte !== 0))
  )
    return err(
      pyInstallerFailure("malformed", `CArchive ${field} is not NUL-padded`),
    );
  if (end === 0 && entry)
    return err(pyInstallerFailure("malformed", "CArchive entry name is empty"));
  const decoded = decodeUtf8PreservingBomOrNull(
    end < 0 ? bytes : bytes.subarray(0, end),
  );
  return decoded === null
    ? err(
        pyInstallerFailure("malformed", `CArchive ${field} is not valid UTF-8`),
      )
    : ok(decoded);
};

const measureCArchiveMembers = (
  entries: readonly CArchiveEntry[],
  tocOffset: number,
): Result<UnaccountedBytes, PyInstallerFailure> => {
  for (const entry of entries) {
    if (isCArchiveDeclaration(entry)) {
      if (
        entry.compressedSize !== 0 ||
        entry.uncompressedSize !== 0 ||
        entry.compressionFlag !== 0
      )
        return err(
          pyInstallerLayoutFailure(
            `CArchive declaration at table index ${String(entry.index)} has local payload or compression`,
          ),
        );
    }
    if (
      entry.compressionFlag === 0 &&
      entry.compressedSize !== entry.uncompressedSize
    )
      return err(
        pyInstallerLayoutFailure(
          `Stored CArchive member size disagrees with its table entry at table index ${String(entry.index)}`,
        ),
      );
    if (entry.offset > tocOffset)
      return err(
        pyInstallerFailure(
          "malformed",
          `CArchive member offset is outside the archive at table index ${String(entry.index)}`,
        ),
      );
  }
  const ranges = entries
    .filter((entry) => entry.compressedSize > 0)
    .map((entry) => ({
      index: entry.index,
      start: entry.offset,
      end: entry.offset + entry.compressedSize,
    }))
    .sort((left, right) => left.start - right.start);
  let occupied = 0;
  let gapBytes = 0;
  let gapCount = 0;
  let firstOffset: number | null = null;
  const recordGap = (end: number) => {
    if (end <= occupied) return;
    gapBytes += end - occupied;
    gapCount += 1;
    firstOffset ??= occupied;
  };
  for (const range of ranges) {
    if (
      !Number.isSafeInteger(range.end) ||
      range.end > tocOffset ||
      range.start < occupied
    )
      return err(
        pyInstallerLayoutFailure(
          `CArchive member extends outside the archive or overlaps another member at table index ${String(range.index)}`,
        ),
      );
    recordGap(range.start);
    occupied = range.end;
  }
  recordGap(tocOffset);
  return ok({ bytes: gapBytes, ranges: gapCount, firstOffset });
};
