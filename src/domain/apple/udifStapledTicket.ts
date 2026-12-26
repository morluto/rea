import { BinaryReader, matchesMagic } from "../binaryContainer.js";
import type { PositionalRead } from "../zipPackageFormat.js";
import {
  UDIF_TRAILER_BYTES,
  UDIF_TRAILER_SIGNATURE,
} from "./diskImageFormat.js";
import { unknownStapledTicket } from "./stapledTicket.js";

const UDIF_VERSION = 4;
const SIGNATURE_OFFSET_FIELD = 296;
const SIGNATURE_LENGTH_FIELD = 304;
const SUPERBLOB_MAGIC = 0xfade0cc0;
const HEADER_BYTES = 12;
const ENTRY_BYTES = 8;
const CHUNK_BYTES = 8192 * ENTRY_BYTES;
const TICKET_SLOT = 0x10002;
const BLOB_WRAPPER_MAGIC = 0xfade0b01;
const BLOB_HEADER_BYTES = 8;

type FieldRead = (offset: number, length: number) => Promise<BinaryReader>;

type UdifTicketSlot =
  | {
      readonly status: "found";
      readonly offset: number;
      readonly length: number;
    }
  | { readonly status: "not-stapled" }
  | ReturnType<typeof unknownStapledTicket>;

const readBlobIndex = async (
  fields: FieldRead,
  start: number,
  indexEnd: number,
) => {
  let firstBlob: number | undefined;
  let ticketBlob: number | undefined;
  for (let at = HEADER_BYTES; at < indexEnd; at += CHUNK_BYTES) {
    const length = Math.min(CHUNK_BYTES, indexEnd - at);
    const index = await fields(start + at, length);
    for (let entry = 0; entry < length; entry += ENTRY_BYTES) {
      const blob = index.u32(entry + 4);
      firstBlob = Math.min(firstBlob ?? blob, blob);
      if (index.u32(entry) === TICKET_SLOT) ticketBlob ??= blob;
    }
  }
  return { firstBlob, ticketBlob };
};

const signatureTicketSlot = async (
  fields: FieldRead,
  start: number,
  length: number,
): Promise<UdifTicketSlot> => {
  const header = await fields(start, HEADER_BYTES);
  const indexEnd = HEADER_BYTES + header.u32(8) * ENTRY_BYTES;
  const index =
    header.u32(0) === SUPERBLOB_MAGIC &&
    header.u32(4) === length &&
    indexEnd <= length
      ? await readBlobIndex(fields, start, indexEnd)
      : undefined;
  if (index?.firstBlob !== indexEnd)
    return unknownStapledTicket(
      `The ${String(length)} bytes at offset ${String(start)} are not a complete code signature SuperBlob.`,
    );
  if (index.ticketBlob === undefined) return { status: "not-stapled" };
  const ticket = index.ticketBlob + BLOB_HEADER_BYTES;
  const wrapper =
    ticket <= length
      ? await fields(start + index.ticketBlob, BLOB_HEADER_BYTES)
      : undefined;
  const ticketLength = (wrapper?.u32(4) ?? 0) - BLOB_HEADER_BYTES;
  if (
    wrapper?.u32(0) !== BLOB_WRAPPER_MAGIC ||
    ticketLength < 0 ||
    ticketLength > length - ticket
  )
    return unknownStapledTicket(
      `The code signature at offset ${String(start)} has a ticket slot without a complete ticket blob.`,
    );
  return { status: "found", offset: start + ticket, length: ticketLength };
};

export const locateUdifTicketSlot = async (
  size: number,
  read: PositionalRead,
): Promise<UdifTicketSlot> => {
  const fields: FieldRead = async (offset, length) =>
    BinaryReader.fromView(await read(offset, length), false, "dmg");
  const trailerOffset = size - UDIF_TRAILER_BYTES;
  const trailer = await fields(trailerOffset, UDIF_TRAILER_BYTES);
  if (!matchesMagic(trailer.bytes, UDIF_TRAILER_SIGNATURE))
    return unknownStapledTicket(
      "The image has no UDIF trailer, and REA reads disk image tickets only from UDIF code signatures.",
    );
  const version = trailer.u32(4);
  if (version !== UDIF_VERSION)
    return unknownStapledTicket(
      `The UDIF trailer declares version ${String(version)}, and REA reads code signature fields only from version ${String(UDIF_VERSION)}.`,
    );
  const offset = trailer.word(SIGNATURE_OFFSET_FIELD, 64);
  if (offset === 0n) return { status: "not-stapled" };
  const length = trailer.word(SIGNATURE_LENGTH_FIELD, 64);
  if (offset + length !== BigInt(trailerOffset))
    return unknownStapledTicket(
      `The UDIF trailer declares a ${String(length)}-byte code signature at offset ${String(offset)}, which does not end at the trailer at offset ${String(trailerOffset)}.`,
    );
  return signatureTicketSlot(fields, Number(offset), Number(length));
};
