import { DEFAULT_NATIVE_STRUCTURE_BYTES } from "./binaryContainer.js";
import type { XtensaInfoDeclarations } from "./binaryTargetTypes.js";
import {
  elfDeclarationFailureMessage,
  readElfTableDeclarations,
  type ElfDeclarationRead,
} from "./elfDeclaredRanges.js";
import {
  readElfSectionHeader,
  type ElfSectionHeader,
} from "./elfSectionHeader.js";
import { visitElfSectionHeaders } from "./elfSectionTable.js";
import { observeElfStringTableEntry } from "./elfStringTable.js";
import { decodeElfSectionNameTable } from "./native/elfSectionNameTable.js";
import { err, ok, type Result } from "./result.js";
import {
  parseXtensaInfo,
  undeclaredXtensaInfo,
  XTENSA_INFO_MAX_BYTES,
} from "./xtensaInfo.js";

const SHT_NOTE = 7;
const SHT_STRTAB = 3;
const NAME_BYTES = DEFAULT_NATIVE_STRUCTURE_BYTES;
const NAME_SCAN_BYTES = 65536;
const READ_BYTES = 64 * 1024;
const SHF_COMPRESSED = 0x800n;
const TRUNCATED = "The file ended inside a declared ELF range.";

const unavailable = (reason: string): XtensaInfoDeclarations =>
  undeclaredXtensaInfo({ status: "unavailable", reason });

type XtensaInfoLookup =
  | {
      readonly state: "found";
      readonly section: ElfSectionHeader;
      readonly little: boolean;
    }
  | { readonly state: "absent" }
  | { readonly state: "unavailable"; readonly reason: string };

function* readSectionNames(
  headerOffset: number,
  width: number,
  elfClass: 32 | 64,
  little: boolean,
): Generator<ElfDeclarationRead, Result<Buffer, string>, Buffer> {
  const headerBytes = yield { offset: headerOffset, size: width };
  if (headerBytes.length !== width) return err(TRUNCATED);
  const header = readElfSectionHeader(headerBytes, elfClass, little);
  if (!header.ok) return err(header.error.message);
  if (header.value.type !== SHT_STRTAB)
    return err("ELF section name table is not a string table");
  if (header.value.size > BigInt(NAME_BYTES))
    return err(
      `ELF section names declare ${String(header.value.size)} bytes, above REA's fixed ${NAME_BYTES}-byte structural budget. This release has no runtime override, and runtime analysis settings do not raise this bound.`,
    );
  const raw = Buffer.alloc(Number(header.value.size));
  const offset = Number(header.value.offset);
  for (let copied = 0; copied < raw.length;) {
    const size = Math.min(READ_BYTES, raw.length - copied);
    const chunk = yield { offset: offset + copied, size };
    if (chunk.length !== size) return err(TRUNCATED);
    copied += chunk.copy(raw, copied);
  }
  const decoded = decodeElfSectionNameTable(
    raw,
    header.value.flags,
    elfClass,
    little,
    Math.max(0, NAME_BYTES - raw.length),
  );
  switch (decoded.state) {
    case "available":
      return ok(decoded.bytes);
    case "malformed":
      return err(decoded.message);
    case "limit":
      return err(
        `Decoded ELF section names require ${String(decoded.requiredBytes)} bytes, above the ${String(decoded.maximumBytes)} bytes left in REA's fixed ${NAME_BYTES}-byte structural budget. This release has no runtime override, and runtime analysis settings do not raise this bound.`,
      );
    case "unsupported":
      return err(
        `ELF section names are unavailable because compression type ${String(decoded.compressionType)} is unsupported`,
      );
    case "configuration":
      return err(`ELF section names are unavailable: ${decoded.error.message}`);
    case "work_limit":
      return err(
        `Decoded ELF section names need more Zstandard frames than ${decoded.setting} (${String(decoded.value)}) admits.`,
      );
  }
}

function* findXtensaInfoSection(
  prefix: Buffer,
  fileSize: number,
): Generator<ElfDeclarationRead, XtensaInfoLookup, Buffer> {
  const unavailableLookup = (reason: string): XtensaInfoLookup => ({
    state: "unavailable",
    reason,
  });
  const declarations = yield* readElfTableDeclarations(prefix, fileSize);
  if (!declarations.ok)
    return unavailableLookup(elfDeclarationFailureMessage(declarations.error));
  const { header: fixed, sections } = declarations.value;
  if (sections.count === 0)
    return unavailableLookup(
      "The image has no section header table, which is where .xtensa.info is declared.",
    );
  const little = fixed.byteOrder === "little";
  if (sections.namesIndex === 0)
    return sections.count > 1
      ? unavailableLookup(
          "ELF section names are unavailable because no section-name string table is declared",
        )
      : { state: "absent" };
  const table = yield* readSectionNames(
    Number(sections.offset) + sections.namesIndex * sections.width,
    sections.width,
    fixed.elfClass,
    little,
  );
  if (!table.ok) return unavailableLookup(table.error);
  const names = table.value;
  const wanted = Buffer.from(".xtensa.info", "latin1");
  let found: ElfSectionHeader | undefined;
  let duplicated = false;
  let limitation: string | undefined;
  let scanned = 0;
  const visited = yield* visitElfSectionHeaders(prefix, fileSize, (section) => {
    const name = observeElfStringTableEntry(
      names,
      section.nameOffset,
      NAME_SCAN_BYTES,
    );
    scanned += name.examinedBytes;
    if (scanned > NAME_BYTES)
      return `Scanning ELF section names exceeds REA's fixed ${NAME_BYTES}-byte structural budget. This release has no runtime override, and runtime analysis settings do not raise this bound.`;
    if (name.state === "outside")
      limitation ??=
        "ELF section names are incomplete because a name offset is outside its string table";
    else if (name.state === "truncated")
      limitation ??=
        "ELF section names are unavailable because a name is not NUL-terminated";
    else if (name.bytes.equals(wanted)) {
      if (found !== undefined) duplicated = true;
      found = section;
    }
    return undefined;
  });
  if (!visited.ok) return unavailableLookup(visited.error);
  if (limitation !== undefined) return unavailableLookup(limitation);
  if (duplicated)
    return unavailableLookup("More than one section is named .xtensa.info.");
  return found === undefined
    ? { state: "absent" }
    : { state: "found", section: found, little };
}

export function* readXtensaElfDeclarations(
  prefix: Buffer,
  fileSize: number,
): Generator<ElfDeclarationRead, XtensaInfoDeclarations, Buffer> {
  const lookup = yield* findXtensaInfoSection(prefix, fileSize);
  if (lookup.state === "unavailable") return unavailable(lookup.reason);
  if (lookup.state === "absent")
    return undeclaredXtensaInfo({ status: "absent" });
  const { section: info, little } = lookup;
  if (info.type !== SHT_NOTE)
    return unavailable(".xtensa.info is not an SHT_NOTE section.");
  if ((info.flags & SHF_COMPRESSED) !== 0n)
    return unavailable(
      ".xtensa.info is compressed (SHF_COMPRESSED); REA reads its note only from uncompressed section bytes.",
    );
  if (info.size > BigInt(XTENSA_INFO_MAX_BYTES))
    return undeclaredXtensaInfo({
      status: "unavailable",
      reason: `.xtensa.info declares ${String(info.size)} bytes, above REA's fixed ${XTENSA_INFO_MAX_BYTES}-byte inspection bound. This release has no runtime override, and runtime analysis settings do not raise this bound.`,
      limit: {
        boundary: "xtensa_info",
        maximum_bytes: XTENSA_INFO_MAX_BYTES,
        declared_bytes: Number(info.size),
        runtime_override: false,
      },
    });
  const size = Number(info.size);
  const contents = yield { offset: Number(info.offset), size };
  if (contents.length !== size) return unavailable(TRUNCATED);
  return parseXtensaInfo(contents, little, info.alignment);
}
