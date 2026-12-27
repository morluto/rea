import {
  APPLE_HELPER_SECTIONS,
  type AppleHelperPlist,
  type AppleHelperRead,
  type AppleHelperSlice,
} from "../../domain/apple/appleDeclarations.js";
import { decodeMachoFixedName } from "../../domain/apple/appleMachoNames.js";
import { machoArchitectureName } from "../../domain/apple/machoCpuIdentity.js";
import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import type { ReadAt } from "../../domain/apple/machoLoadCommandReader.js";
import {
  admitMachoSectionPayload,
  isMachoZeroFillSection,
  machoSectionHeaderSize,
  readMachoSectionHeader,
  type MachoSectionHeader,
} from "../../domain/apple/machoSectionHeader.js";
import {
  machoSegmentSectionTableFits,
  readMachoSegmentHeader,
} from "../../domain/apple/machoSegmentHeader.js";
import {
  bufferByteSource,
  readByteSourceSlice,
} from "../../domain/byteSource.js";
import {
  malformedInput,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import { readApplePropertyList } from "./ApplePropertyList.js";
import {
  machoSliceRanges,
  readMachoSliceCommands,
  type MachoSliceRange,
} from "./MachoSlices.js";

const segmentSections = (
  body: Uint8Array,
  wide: boolean,
): MachoSectionHeader[] => {
  const segment = readMachoSegmentHeader(body, wide, true);
  if (!segment.ok) throw malformedInput("mach-o", segment.error.message);
  if (!machoSegmentSectionTableFits(segment.value, body.byteLength, wide))
    throw malformedInput(
      "mach-o",
      "Mach-O section table exceeds its segment command",
    );
  const size = machoSectionHeaderSize(wide);
  return Array.from({ length: segment.value.sectionCount }, (_, index) => {
    const start = segment.value.headerSize + index * size;
    const section = readMachoSectionHeader(
      body.subarray(start, start + size),
      wide,
      true,
    );
    if (!section.ok) throw malformedInput("mach-o", section.error.message);
    return section.value;
  });
};

const readSlice = async (
  readAt: ReadAt,
  range: MachoSliceRange,
): Promise<AppleHelperSlice> => {
  if (range.issue !== null) throw malformedInput("mach-o", range.issue);
  const found = new Map<string, MachoSectionHeader[]>();
  const header = await readMachoSliceCommands(
    readAt,
    range,
    ({ command, body }) => {
      if (command !== LC.SEGMENT && command !== LC.SEGMENT_64) return;
      for (const section of segmentSections(body, command === LC.SEGMENT_64)) {
        const name = `${decodeMachoFixedName(section.segmentNameBytes)},${decodeMachoFixedName(section.nameBytes)}`;
        found.set(name, [...(found.get(name) ?? []), section]);
      }
    },
  );
  const plist = async (
    key: AppleHelperPlist,
  ): Promise<AppleHelperSlice["plists"][AppleHelperPlist]> => {
    const [section, repeated] = found.get(APPLE_HELPER_SECTIONS[key]) ?? [];
    if (section === undefined) return { kind: "absent" };
    if (repeated !== undefined)
      return {
        kind: "malformed",
        reason: "The section occurs more than once.",
      };
    if (isMachoZeroFillSection(section.flags))
      return { kind: "malformed", reason: "The section has no file content." };
    const admitted = admitMachoSectionPayload(section, range.size);
    if (!admitted.ok)
      return { kind: "malformed", reason: admitted.error.message };
    return readApplePropertyList(
      trimPadding(
        Buffer.from(
          await readAt(range.offset + section.offset, Number(section.size)),
        ),
      ),
    );
  };
  return {
    architecture: machoArchitectureName(header.cpuType, header.cpuSubtype),
    plists: { info: await plist("info"), launchd: await plist("launchd") },
  };
};

const trimPadding = (bytes: Buffer): Buffer => {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) end -= 1;
  return bytes.subarray(0, end);
};

export const readHelperPropertyLists = async (
  bytes: Buffer,
): Promise<AppleHelperRead> => {
  const source = bufferByteSource(bytes);
  const readAt: ReadAt = (offset, length) =>
    readByteSourceSlice(source, offset, length);
  try {
    const slices: AppleHelperSlice[] = [];
    for (const range of await machoSliceRanges(readAt, bytes.length))
      slices.push(await readSlice(readAt, range));
    return { kind: "read", slices };
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return { kind: "unknown", reason: cause.message };
  }
};
