import type { FileHandle } from "node:fs/promises";

import { unrecognizedStapledTicket } from "../domain/apple/stapledTicket.js";
import { locateUdifTicketSlot } from "../domain/apple/udifStapledTicket.js";
import type { MacosDmgMetadata } from "../domain/formatMetadata/stapledTicketMetadata.js";
import { createExactArtifactRead } from "./ArtifactFileRange.js";
import { inspectStapledTicket } from "./macosPkg/XarHeapCoverage.js";

export const readDmgStapledTicket = async (
  handle: Pick<FileHandle, "read">,
  fileSize: number,
  signal?: AbortSignal,
): Promise<MacosDmgMetadata["stapled_ticket"]> => {
  const read = createExactArtifactRead("dmg", handle, fileSize, signal);
  const slot = await locateUdifTicketSlot(fileSize, read);
  if (slot.status !== "found") return slot;
  const { offset, length } = slot;
  const { sha256, magic } = await inspectStapledTicket(read, offset, length);
  return magic === "s8ch"
    ? { status: "stapled", offset, length, sha256 }
    : unrecognizedStapledTicket(
        `The ${String(length)}-byte ticket blob at offset ${String(offset)}`,
      );
};
