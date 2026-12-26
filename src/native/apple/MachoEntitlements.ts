import { decodeDerPropertyList } from "../../domain/apple/derPropertyList.js";
import type { Entitlements } from "../../domain/apple/provisioningEntitlements.js";
import type { SignedEntitlementSlice } from "../../domain/apple/provisioningProfile.js";
import {
  validateFatSliceIdentity,
  type FatSliceDeclaration,
} from "../../domain/apple/machoContainer.js";
import type { SignedEntitlements } from "../../domain/apple/signedEntitlementComparison.js";
import { machoArchitectureName } from "../../domain/apple/machoCpuIdentity.js";
import { LC } from "../../domain/apple/machoLoadCommandCodes.js";
import {
  frameLoadCommands,
  readMachoContainer,
  readSliceCommandTable,
  type ReadAt,
} from "../../domain/apple/machoLoadCommandReader.js";
import { readMachoLinkeditDataCommand } from "../../domain/apple/machoLoadCommands.js";
import { BinaryReader } from "../../domain/binaryContainer.js";
import {
  readByteSourceSlice,
  type ByteSource,
} from "../../domain/byteSource.js";
import { equalJsonValues, type JsonValue } from "../../domain/jsonValue.js";
import {
  malformedInput,
  ParseFailureError,
} from "../../domain/parseFailure.js";
import { readFailureError } from "../../resources/index.js";
import {
  decodeProvisioningPropertyList,
  projectPropertyList,
} from "./ProvisioningPropertyList.js";

const FORMAT = "code-signature";
const EMBEDDED_SIGNATURE_MAGIC = 0xfade0cc0;
const ENTITLEMENT_SLOTS = {
  xml: { slot: 5, magic: 0xfade7171 },
  der: { slot: 7, magic: 0xfade7172 },
} as const;
const MAX_BLOBS = 128;
const MAX_ENTITLEMENT_BYTES = 4 * 1024 * 1024;

type EntitlementForm = keyof typeof ENTITLEMENT_SLOTS;

interface SliceRange {
  readonly offset: number;
  readonly size: number;
  readonly architecture: string;
  readonly issue: string | null;
  readonly fat: FatSliceDeclaration | null;
}

const malformed = (detail: string) => malformedInput(FORMAT, detail);

const sliceRanges = async (
  readAt: ReadAt,
  size: number,
): Promise<readonly SliceRange[]> => {
  const container = await readMachoContainer(readAt, size);
  if (container.kind === "not-mach-o")
    throw malformedInput("mach-o", "The executable is not a Mach-O file");
  if (container.kind === "issue") throw readFailureError(container.failure);
  if (container.kind === "thin")
    return [
      { offset: 0, size, architecture: "unknown", issue: null, fat: null },
    ];
  const { header, hidden } = container;
  if (hidden?.status === "failed") throw readFailureError(hidden.failure);
  return [
    ...header.slices.map((declaration, index) => ({
      declaration,
      rangeIssue: header.rangeIssues[index] ?? null,
    })),
    ...(hidden === null ? [] : [hidden]),
  ].map(({ declaration, rangeIssue }) => ({
    offset: declaration.offset,
    size: declaration.size,
    architecture: machoArchitectureName(
      declaration.cpuType,
      declaration.cpuSubtype,
    ),
    issue: rangeIssue?.detail ?? null,
    fat: declaration,
  }));
};

const readSignatureBlobs = async (
  readAt: ReadAt,
  base: number,
  available: number,
): Promise<Partial<Record<EntitlementForm, Buffer>>> => {
  const read = async (
    offset: number,
    length: number,
  ): Promise<BinaryReader> => {
    if (offset + length > available)
      throw malformed("Code signature extends beyond its declared range");
    const bytes = Buffer.from(await readAt(base + offset, length));
    if (bytes.length !== length)
      throw malformed("Code signature extends beyond the file");
    return new BinaryReader(bytes, false, FORMAT);
  };
  const header = await read(0, 12);
  if (header.u32(0) !== EMBEDDED_SIGNATURE_MAGIC)
    throw malformed("Code signature is not an embedded signature");
  const length = header.u32(4);
  const blobs = header.u32(8);
  if (length > available)
    throw malformed("Code signature extends beyond its declared range");
  if (blobs > MAX_BLOBS)
    throw malformed(
      `Code signature declares ${String(blobs)} blobs, above the ${String(MAX_BLOBS)}-blob allowance`,
    );
  const index = await read(12, blobs * 8);
  const found: Partial<Record<EntitlementForm, Buffer>> = {};
  for (const form of ["xml", "der"] as const) {
    const { slot, magic } = ENTITLEMENT_SLOTS[form];
    for (let at = 0; at < index.bytes.length; at += 8) {
      if (index.u32(at) !== slot) continue;
      if (found[form] !== undefined)
        throw malformed(`Code signature declares ${form} entitlements twice`);
      const offset = index.u32(at + 4);
      const blob = await read(offset, 8);
      const size = blob.u32(4);
      if (blob.u32(0) !== magic || size < 8 || offset + size > length)
        throw malformed(`Code signature ${form} entitlements blob is invalid`);
      if (size > MAX_ENTITLEMENT_BYTES)
        throw malformed(
          `Code signature ${form} entitlements occupy ${String(size)} bytes, above the ${String(MAX_ENTITLEMENT_BYTES)}-byte allowance`,
        );
      found[form] = (await read(offset + 8, size - 8)).bytes;
    }
  }
  return found;
};

const readSlice = async (
  readAt: ReadAt,
  range: SliceRange,
): Promise<SignedEntitlements> => {
  let { architecture } = range;
  const result = (
    status: SignedEntitlementSlice["status"],
    facts: Partial<
      Pick<SignedEntitlementSlice, "source" | "forms_agree" | "reason">
    > = {},
    entitlements: Entitlements | null = null,
    ambiguous = false,
  ): SignedEntitlements => ({
    slice: {
      architecture,
      file_offset: range.offset,
      status,
      source: null,
      forms_agree: null,
      reason: null,
      ...facts,
    },
    entitlements,
    ambiguous,
  });
  if (range.issue !== null)
    return result("unreadable", { reason: range.issue });
  try {
    const table = await readSliceCommandTable(readAt, range.offset, range.size);
    if (table.status === "failed") throw readFailureError(table.failure);
    const conflict =
      range.fat === null
        ? null
        : validateFatSliceIdentity(range.fat, table.header);
    if (conflict !== null) throw malformed(conflict);
    architecture = machoArchitectureName(
      table.header.cpuType,
      table.header.cpuSubtype,
    );
    const signatures: { dataOffset: number; dataSize: number }[] = [];
    const framed = frameLoadCommands(table, ({ command, body }) => {
      if (command !== LC.CODE_SIGNATURE) return;
      const data = readMachoLinkeditDataCommand(command, body, true);
      if (data === null) throw malformed("LC_CODE_SIGNATURE is too short");
      signatures.push(data);
    });
    if (framed.status === "failed") throw readFailureError(framed.failure);
    const [signature, repeated] = signatures;
    if (signature === undefined) return result("unsigned");
    if (repeated !== undefined)
      throw malformed("The slice has more than one LC_CODE_SIGNATURE");
    if (signature.dataOffset + signature.dataSize > range.size)
      throw malformed("Code signature extends beyond its slice");
    const { der, xml } = await readSignatureBlobs(
      readAt,
      range.offset + signature.dataOffset,
      signature.dataSize,
    );
    const binary =
      der === undefined
        ? undefined
        : projectPropertyList(decodeDerPropertyList(der)).values;
    const text =
      xml === undefined ? undefined : decodeProvisioningPropertyList(xml);
    const entitlements = binary ?? text?.values;
    if (entitlements === undefined) return result("no-entitlements", {}, {});
    return result(
      "read",
      {
        source: binary === undefined ? "xml" : "der",
        forms_agree:
          binary === undefined ||
          text === undefined ||
          text.repeatedKeys !== null
            ? null
            : equalJsonValues(binary as JsonValue, text.values as JsonValue),
        reason: text?.repeatedKeys ?? null,
      },
      entitlements,
      binary === undefined && text?.repeatedKeys != null,
    );
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return result("unreadable", { reason: cause.message });
  }
};

export const readMachoEntitlements = async (
  source: ByteSource,
): Promise<readonly SignedEntitlements[]> => {
  const readAt: ReadAt = (offset, length) =>
    readByteSourceSlice(source, offset, length);
  const slices: SignedEntitlements[] = [];
  for (const range of await sliceRanges(readAt, source.size))
    slices.push(await readSlice(readAt, range));
  return slices;
};
