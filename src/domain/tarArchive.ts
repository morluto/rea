import { trimTrailing } from "../kernel/trimEdges.js";
import { decodeUtf8PreservingBomOrNull } from "./strictUtf8.js";
import type { Budget } from "./budget.js";
import {
  isTarDirectoryHeader,
  isZeroBlock,
  parseTarNumber,
  TAR_BLOCK_BYTES,
  TAR_TYPEFLAGS,
  tarHeaderChecksumMatches,
  tarHeaderDialect,
  tarPaddedSize,
  tarStoredDataBytes,
  walkPaxRecords,
} from "./tarFormat.js";

export interface TarEntry {
  path: string;
  type:
    | "file"
    | "hardlink"
    | "symlink"
    | "character"
    | "block"
    | "directory"
    | "fifo"
    | "unknown";
  mode: string | null;
  size: number;
  uid: number | null;
  gid: number | null;
  user: string | null;
  group: string | null;
  link_target: string | null;
}
export interface TarOptions<E> {
  formatFailure: (
    kind: "malformed" | "unsupported" | "truncated",
    message: string,
  ) => E;
  capacityFailure: (resource: string, maximum: number, message: string) => E;
  allowanceFailure: (resource: string, maximum: number, message: string) => E;
  onEntry?: (
    entry: TarEntry,
    data: Uint8Array,
    typeflag: number,
    size: number,
    undecodable: boolean,
  ) => void;
  onBlock?: () => void;
  retainEntries?: boolean;
  requireEndMarkers?: boolean;
}
type TarParse<E> = {
  readonly entries: TarEntry[];
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly error?: E;
  undecodableNames: number;
  trailingNonZeroBytes: number;
};
const nonempty = (value: string | undefined): string | null => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
};
const UTF8_LENIENT = new TextDecoder("utf-8", { ignoreBOM: true });

/** Decode all bytes of a tar text value, retaining undecodable-name reporting. */
const tarValueText = (
  bytes: Uint8Array,
): { readonly text: string; readonly undecodable: boolean } => {
  const strict = decodeUtf8PreservingBomOrNull(bytes);
  return strict === null
    ? { text: UTF8_LENIENT.decode(bytes), undecodable: true }
    : { text: strict, undecodable: false };
};

/** Fixed header and GNU long-name fields end at NUL; PAX values do not. */
const tarText = (
  bytes: Uint8Array,
): { readonly text: string; readonly undecodable: boolean } => {
  const end = bytes.indexOf(0);
  return tarValueText(end === -1 ? bytes : bytes.subarray(0, end));
};

const MAX_SAFE_TAR_NUMBER = BigInt(Number.MAX_SAFE_INTEGER);

/** Convert a tar numeric field to a safe non-negative integer, or null. */
const nonNegativeTarNumber = (bytes: Uint8Array): number | null => {
  const value = parseTarNumber(bytes);
  if (value === undefined || value < 0n || value > MAX_SAFE_TAR_NUMBER)
    return null;
  return Number(value);
};

const tarType = (flag: number): TarEntry["type"] => {
  if ((TAR_TYPEFLAGS.regular as readonly number[]).includes(flag))
    return "file";
  switch (flag) {
    case TAR_TYPEFLAGS.hardLink:
      return "hardlink";
    case TAR_TYPEFLAGS.symlink:
      return "symlink";
    case TAR_TYPEFLAGS.characterDevice:
      return "character";
    case TAR_TYPEFLAGS.blockDevice:
      return "block";
    case TAR_TYPEFLAGS.directory:
      return "directory";
    case TAR_TYPEFLAGS.fifo:
      return "fifo";
    default:
      return "unknown";
  }
};

/**
 * GNU long name/link and PAX headers that may precede one tar entry. Real
 * archives use at most a few; a longer run is refused before it costs work.
 */
const MAX_TAR_EXTENSION_HEADERS = 8;

/** The PAX record keys this reader applies to the following entry. */
const PAX_KEYS = [
  "path",
  "linkpath",
  "size",
  "uid",
  "gid",
  "uname",
  "gname",
] as const;

/**
 * PAX text values a global record can repeat into every later row. Numeric
 * keys are parsed to numbers and do not repeat text.
 */
const GLOBAL_PAX_TEXT_KEYS = ["path", "linkpath", "uname", "gname"] as const;

const paxId = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^[0-9]+$/u.test(value)) return undefined;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : undefined;
};

/** Archive paths ignore leading ./ segments and trailing slashes. */
export const logicalTarPath = (name: string): string =>
  trimTrailing(
    name.replace(/^(?:\.\/)+/u, ""),
    (character) => character === "/",
  );

type PaxKey = (typeof PAX_KEYS)[number];

const PAX_KEY_SET: ReadonlySet<string> = new Set(PAX_KEYS);

const isPaxKey = (key: string): key is PaxKey => PAX_KEY_SET.has(key);

const sparseTarFailure = <E>(
  options: TarOptions<E>,
  memberName: string,
  offset: number,
) =>
  options.formatFailure(
    "unsupported",
    `${memberName} has a GNU sparse entry at offset ${String(offset)}; this reader does not expand sparse files.`,
  );

export const parseTar = <E>(
  bytes: Uint8Array,
  maxEntries: number,
  memberName: string,
  byteBudget: { readonly resource: string; readonly budget: Budget },
  options: TarOptions<E>,
): TarParse<E> => {
  const entries: TarEntry[] = [];
  const files = new Map<string, Uint8Array>();
  const result = {
    entries,
    files,
    undecodableNames: 0,
    trailingNonZeroBytes: 0,
  };
  if (options.requireEndMarkers && bytes.length % TAR_BLOCK_BYTES !== 0)
    return {
      ...result,
      error: options.formatFailure(
        "truncated",
        "Truncated tar header or padding.",
      ),
    };
  let offset = 0;
  let longname: ReturnType<typeof tarText> | undefined;
  let longlink: ReturnType<typeof tarText> | undefined;
  // Only the PAX keys this reader uses are kept, so a run of headers with
  // fresh keys cannot grow or repeatedly copy an object.
  const pax: Partial<Record<(typeof PAX_KEYS)[number], string>> = {};
  let extensionHeaders = 0;
  let pendingMemberHeader: number | undefined;
  const pendingExtensionTypes = new Set<number>();
  const finish = (): TarParse<E> =>
    pendingMemberHeader === undefined
      ? result
      : {
          ...result,
          error: options.formatFailure(
            "malformed",
            "Tar per-file extension at offset " +
              String(pendingMemberHeader) +
              " in " +
              memberName +
              " has no following member.",
          ),
        };
  const paxUndecodable = new Set<string>();
  // Global (g) records apply to every later entry; per-file (x) records only
  // to the next one, and override global values for it.
  const globalPax: Partial<Record<(typeof PAX_KEYS)[number], string>> = {};
  const globalUndecodable = new Set<string>();
  // An empty local record suppresses the inherited value for this entry.
  const paxText = (key: (typeof GLOBAL_PAX_TEXT_KEYS)[number]) => {
    const local = pax[key];
    return local === "" ? undefined : (local ?? globalPax[key]);
  };
  // Global numeric fields are parsed once per global record, not per entry:
  // a long global value would otherwise be rescanned for every later row.
  let globalUid: number | undefined;
  let globalGid: number | undefined;
  let globalSize: { readonly value: number } | "invalid" | undefined;
  // The caller has charged the expanded tar bytes. Charge each reuse of
  // global text before materializing the next entry.
  const { resource, budget } = byteBudget;
  while (offset + TAR_BLOCK_BYTES <= bytes.length) {
    options.onBlock?.();
    const header = bytes.subarray(offset, offset + TAR_BLOCK_BYTES);
    if (isZeroBlock(header)) {
      for (let at = offset + TAR_BLOCK_BYTES; at < bytes.length; at += 1) {
        if (at % TAR_BLOCK_BYTES === 0) options.onBlock?.();
        if (bytes[at] !== 0) result.trailingNonZeroBytes += 1;
      }
      if (pendingMemberHeader !== undefined) return finish();
      if (
        options.requireEndMarkers &&
        (offset + 2 * TAR_BLOCK_BYTES > bytes.length ||
          !isZeroBlock(
            bytes.subarray(
              offset + TAR_BLOCK_BYTES,
              offset + 2 * TAR_BLOCK_BYTES,
            ),
          ))
      )
        return {
          ...result,
          error: options.formatFailure(
            "truncated",
            "Truncated tar end-of-archive markers.",
          ),
        };
      return finish();
    }
    if (!tarHeaderChecksumMatches(header))
      return {
        ...result,
        error: options.formatFailure(
          "malformed",
          `tar header checksum failed in ${memberName} at offset ${String(offset)}.`,
        ),
      };
    const typeFlag = header[156] ?? 0;
    // Old GNU sparse entries ('S') carry a sparse map and may be followed by
    // extension blocks their size field does not count.
    if (typeFlag === TAR_TYPEFLAGS.gnuSparse)
      return {
        ...result,
        error: sparseTarFailure(options, memberName, offset),
      };
    const extension =
      typeFlag === TAR_TYPEFLAGS.gnuLongName ||
      typeFlag === TAR_TYPEFLAGS.gnuLongLink ||
      typeFlag === TAR_TYPEFLAGS.paxLocal ||
      typeFlag === TAR_TYPEFLAGS.paxGlobal;
    if (pendingExtensionTypes.has(typeFlag))
      return {
        ...result,
        error: options.formatFailure(
          "malformed",
          `Tar per-file extension at offset ${String(offset)} in ${memberName} follows another of the same type before its member.`,
        ),
      };
    // A PAX size record (local `x` overriding inherited global `g`) overrides
    // the following entry's header size field; reading or skipping by the
    // header field would desynchronize the stream.
    let size: number | null;
    if (!extension && pax.size !== undefined && pax.size !== "") {
      const parsedSize = paxId(pax.size);
      if (parsedSize === undefined)
        return {
          ...result,
          error: options.formatFailure(
            "malformed",
            `PAX size record is not a decimal byte count in ${memberName} at offset ${String(offset)}.`,
          ),
        };
      size = parsedSize;
    } else if (!extension && pax.size !== "" && globalSize !== undefined) {
      if (globalSize === "invalid")
        return {
          ...result,
          error: options.formatFailure(
            "malformed",
            `PAX size record is not a decimal byte count in ${memberName} at offset ${String(offset)}.`,
          ),
        };
      size = globalSize.value;
    } else {
      size = nonNegativeTarNumber(header.subarray(124, 136));
    }
    if (size === null)
      return {
        ...result,
        error: options.formatFailure(
          "malformed",
          `tar size field is unreadable in ${memberName} at offset ${String(offset)}.`,
        ),
      };
    // Only POSIX ustar headers carry a path prefix at 345. GNU headers
    // ("ustar  \0") keep atime, ctime and sparse data there instead.
    const prefix =
      tarHeaderDialect(header) === "ustar"
        ? tarText(header.subarray(345, 500))
        : { text: "", undecodable: false };
    const rawName = tarText(header.subarray(0, 100));
    const headerName =
      prefix.text.length > 0 ? `${prefix.text}/${rawName.text}` : rawName.text;
    const paxPath = paxText("path");
    const rawPath = paxPath ?? longname?.text ?? headerName;
    const storedSize = extension
      ? size
      : tarStoredDataBytes(typeFlag, rawPath, size);
    const dataStart = offset + TAR_BLOCK_BYTES;
    if (dataStart + storedSize > bytes.length)
      return {
        ...result,
        error: options.formatFailure(
          "truncated",
          `tar member in ${memberName} extends past the end of the archive.`,
        ),
      };
    const payload = bytes.subarray(dataStart, dataStart + storedSize);
    if (extension) {
      if (typeFlag !== TAR_TYPEFLAGS.paxGlobal) {
        pendingExtensionTypes.add(typeFlag);
        pendingMemberHeader ??= offset;
      }
      extensionHeaders += 1;
      if (extensionHeaders > MAX_TAR_EXTENSION_HEADERS)
        return {
          ...result,
          error: options.allowanceFailure(
            "tar_extension_headers",
            MAX_TAR_EXTENSION_HEADERS,
            `${memberName} has more than ${String(MAX_TAR_EXTENSION_HEADERS)} extension headers before an entry at offset ${String(offset)}.`,
          ),
        };
    }
    if (
      typeFlag === TAR_TYPEFLAGS.gnuLongName ||
      typeFlag === TAR_TYPEFLAGS.gnuLongLink
    ) {
      const decoded = tarText(payload);
      if (typeFlag === TAR_TYPEFLAGS.gnuLongName) longname = decoded;
      else longlink = decoded;
      offset = dataStart + tarPaddedSize(size);
      continue;
    }
    if (
      typeFlag === TAR_TYPEFLAGS.paxLocal ||
      typeFlag === TAR_TYPEFLAGS.paxGlobal
    ) {
      // Only the keys this reader applies are kept: a header of many short
      // records with distinct keys would otherwise grow one entry per record.
      const fields: Partial<Record<PaxKey, string>> = {};
      const undecodable = new Set<string>();
      let sparse = false;
      const paxError = walkPaxRecords(payload, (keyBytes, valueBytes) => {
        const key = Buffer.from(keyBytes).toString("utf8");
        if (key.startsWith("GNU.sparse.")) sparse = true;
        if (!isPaxKey(key)) return;
        const decoded = tarValueText(valueBytes);
        fields[key] = decoded.text;
        if (decoded.undecodable) undecodable.add(key);
        else undecodable.delete(key);
      });
      if (paxError !== undefined)
        return {
          ...result,
          error: options.formatFailure(
            "malformed",
            `PAX extended header in ${memberName} at offset ${String(offset)} has an unreadable record at byte ${String(paxError.offset)}.`,
          ),
        };
      // GNU PAX sparse formats rename the entry and store only the mapped
      // segments, so its name, size and bytes would all be wrong as a file.
      if (sparse)
        return {
          ...result,
          error: sparseTarFailure(options, memberName, offset),
        };
      const isGlobal = typeFlag === TAR_TYPEFLAGS.paxGlobal;
      const target = isGlobal ? globalPax : pax;
      const targetUndecodable = isGlobal ? globalUndecodable : paxUndecodable;
      for (const key of PAX_KEYS) {
        const value = fields[key];
        if (value === undefined) continue;
        // An empty global value deletes the earlier global override, so later
        // entries read their own header fields again.
        if (isGlobal && value.length === 0) {
          delete target[key];
          targetUndecodable.delete(key);
          continue;
        }
        target[key] = value;
        if (undecodable.has(key)) targetUndecodable.add(key);
        else targetUndecodable.delete(key);
      }
      if (isGlobal) {
        globalUid = paxId(globalPax.uid);
        globalGid = paxId(globalPax.gid);
        if (globalPax.size === undefined) globalSize = undefined;
        else {
          const parsedSize = paxId(globalPax.size);
          globalSize =
            parsedSize === undefined ? "invalid" : { value: parsedSize };
        }
      }
      offset = dataStart + tarPaddedSize(size);
      continue;
    }
    if (entries.length >= maxEntries)
      return {
        ...result,
        error: options.capacityFailure(
          memberName.startsWith("control")
            ? "max_control_entries"
            : "max_data_entries",
          maxEntries,
          `tar entry count in ${memberName} exceeds the selected budget of ${String(maxEntries)}.`,
        ),
      };
    let inheritedBytes = 0;
    for (const key of GLOBAL_PAX_TEXT_KEYS) {
      const inherited = pax[key] === undefined ? globalPax[key] : undefined;
      if (inherited !== undefined) inheritedBytes += inherited.length;
    }
    if (!budget.tryCharge(inheritedBytes))
      return {
        ...result,
        error: options.capacityFailure(
          resource,
          budget.maximum,
          `global PAX text repeated into ${memberName} entries exceeds the selected ${resource} budget of ${String(budget.maximum)} at offset ${String(offset)}.`,
        ),
      };
    const undecodableField = (key: PaxKey) =>
      pax[key] !== undefined
        ? paxUndecodable.has(key)
        : globalUndecodable.has(key);
    const path = logicalTarPath(rawPath);
    const headerLink = tarText(header.subarray(157, 257));
    const paxLink = paxText("linkpath");
    const linkText = paxLink ?? longlink?.text ?? headerLink.text;
    const link = linkText.length === 0 ? null : linkText;
    const nameUndecodable =
      paxPath !== undefined
        ? undecodableField("path")
        : (longname?.undecodable ??
          (rawName.undecodable || prefix.undecodable));
    const linkUndecodable =
      paxLink !== undefined
        ? undecodableField("linkpath")
        : (longlink?.undecodable ?? headerLink.undecodable);
    if (nameUndecodable || linkUndecodable) result.undecodableNames += 1;
    const mode = nonNegativeTarNumber(header.subarray(100, 108));
    // PAX owner records override the fixed fields, which can hold shortened
    // or fallback values.
    const uid =
      (pax.uid === undefined ? globalUid : paxId(pax.uid)) ??
      nonNegativeTarNumber(header.subarray(108, 116));
    const gid =
      (pax.gid === undefined ? globalGid : paxId(pax.gid)) ??
      nonNegativeTarNumber(header.subarray(116, 124));
    const user = nonempty(
      paxText("uname") ?? tarText(header.subarray(265, 297)).text,
    );
    const group = nonempty(
      paxText("gname") ?? tarText(header.subarray(297, 329)).text,
    );
    const type = isTarDirectoryHeader(typeFlag, rawPath)
      ? "directory"
      : tarType(typeFlag);
    const entry: TarEntry = {
      path: path.length === 0 ? "." : path,
      type,
      // An unreadable mode stays unknown rather than reading as 0000.
      mode: mode === null ? null : mode.toString(8).padStart(4, "0"),
      size: storedSize,
      uid,
      gid,
      user,
      group,
      link_target: type === "symlink" || type === "hardlink" ? link : null,
    };
    options.onEntry?.(
      entry,
      payload,
      typeFlag,
      size,
      nameUndecodable || linkUndecodable,
    );
    if (options.retainEntries !== false) {
      entries.push(entry);
      if (type === "file") files.set(path.length === 0 ? "." : path, payload);
    }
    longname = undefined;
    longlink = undefined;
    for (const key of PAX_KEYS) delete pax[key];
    extensionHeaders = 0;
    pendingMemberHeader = undefined;
    pendingExtensionTypes.clear();
    paxUndecodable.clear();
    offset = dataStart + tarPaddedSize(storedSize);
  }
  // Without an end-of-archive block the stream must stop exactly on a block
  // boundary; a partial header or missing member padding means it was cut off.
  if (offset !== bytes.length)
    return {
      ...result,
      error: options.formatFailure(
        "truncated",
        `${memberName} ends inside a tar block at offset ${String(Math.min(offset, bytes.length))}.`,
      ),
    };
  if (options.requireEndMarkers)
    return {
      ...result,
      error: options.formatFailure(
        "truncated",
        "Truncated tar header or missing end-of-archive markers.",
      ),
    };
  return finish();
};
