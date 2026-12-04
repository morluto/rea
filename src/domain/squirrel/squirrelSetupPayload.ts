import type { PrefixedByteSource } from "../byteSource.js";
import { readPeImageFromReader } from "../native/peImage.js";
import {
  computePeOverlay,
  IMAGE_SCN_CNT_CODE,
  IMAGE_SCN_CNT_INITIALIZED_DATA,
  IMAGE_SCN_CNT_UNINITIALIZED_DATA,
  peOverlayHeaderFacts,
} from "../native/peOverlay.js";
import { MAX_INSPECT_PE_DIRECTORY_ENTRIES } from "../native/peResources.js";
import { ParseFailureError, truncatedInput } from "../parseFailure.js";
import { locatePeResourcePayloads } from "../pe/peResourceLayout.js";
import { hasZipSignature } from "../zipPackageFormat.js";
import { SQUIRREL_SETUP_RESOURCE } from "./squirrelPackage.js";

/** Limitation wording owned by the payload locator. */
export const SQUIRREL_SETUP_LIMITATIONS = {
  noPayload:
    "No Squirrel payload was located: the image has no ZIP in its DATA/131 resource or at the start of its overlay. The installer layout is unknown.",
  resourceNotZip: (offset: number) =>
    `The DATA/131 resource at file offset ${String(offset)} does not start with a ZIP signature; it was not read as a Squirrel bundle.`,
  overlayBesideResource:
    "The image also carries a ZIP at the start of its overlay; only the DATA/131 resource bundle was read.",
  overlayUnknown: (detail: string) =>
    `The PE overlay could not be located (${detail}); an appended payload was not looked for.`,
  resourceUnknown: (detail: string) =>
    `The PE resource tree could not be read (${detail}); a DATA/131 bundle was not looked for.`,
  multipleResourceLanguages: (count: number) =>
    `The DATA/131 resource has ${String(count)} language entries; the first was read.`,
} as const;

/** Where a Setup.exe keeps its payload, and how it was found. */
export interface SquirrelSetupPayload {
  readonly location: "resource" | "overlay";
  readonly foundBy: string;
  readonly offset: number;
  readonly bytes: number;
}

/**
 * Where a Setup.exe keeps its payload: the DATA/131 resource the Squirrel
 * stub reads, else a ZIP that starts the PE overlay. Only the PE headers,
 * the resource directories on that path and four leading payload bytes are
 * read. An unreadable resource tree or overlay is a limitation, not absence;
 * a resource-walk allowance and a malformed PE header remain failures.
 */
export const locateSquirrelSetupPayload = async (
  source: PrefixedByteSource,
): Promise<{
  readonly imageFormat: "pe32" | "pe32-plus";
  readonly payload: SquirrelSetupPayload | undefined;
  readonly limitations: readonly string[];
}> => {
  const limitations: string[] = [];
  const image = await readPeImageFromReader(
    { size: source.size, prefix: source.prefix, readRange: source.readRange },
    "headers",
  );
  const imageFormat = image.bits === 64 ? "pe32-plus" : "pe32";
  // A section whose raw bytes leave the file means the download was cut
  // short; its resources and overlay are unreadable, not absent.
  const headerFacts = peOverlayHeaderFacts(image);
  for (const section of headerFacts.sections)
    if (
      // A section marked only as uninitialized data does not extend the
      // on-disk image, as the overlay owner decides; it is not truncation.
      !(
        section.sizeOfRawData > 0 &&
        (section.characteristics & IMAGE_SCN_CNT_UNINITIALIZED_DATA) !== 0 &&
        (section.characteristics &
          (IMAGE_SCN_CNT_CODE | IMAGE_SCN_CNT_INITIALIZED_DATA)) ===
          0
      ) &&
      section.pointerToRawData + section.sizeOfRawData > source.size
    )
      throw truncatedInput(
        "pe",
        `PE section ${JSON.stringify(section.name)} raw data ends at ${String(section.pointerToRawData + section.sizeOfRawData)}, past the ${String(source.size)}-byte file; the Setup.exe is truncated.`,
        { field: "SizeOfRawData" },
      );
  const read = async (offset: number, length: number) => {
    if (offset < 0 || length > source.size - offset) return undefined;
    return source.readRange(offset, length);
  };
  let resource: SquirrelSetupPayload | undefined;
  try {
    const ranges = await locatePeResourcePayloads(
      source.prefix,
      source.size,
      read,
      SQUIRREL_SETUP_RESOURCE.type,
      SQUIRREL_SETUP_RESOURCE.id,
      MAX_INSPECT_PE_DIRECTORY_ENTRIES,
    );
    const first = ranges[0];
    if (ranges.length > 1)
      limitations.push(
        SQUIRREL_SETUP_LIMITATIONS.multipleResourceLanguages(ranges.length),
      );
    if (first !== undefined) {
      const head = await read(first.offset, Math.min(4, first.bytes));
      if (head !== undefined && hasZipSignature(head))
        resource = {
          location: "resource",
          foundBy: `PE resource type "${SQUIRREL_SETUP_RESOURCE.type}" ID ${String(SQUIRREL_SETUP_RESOURCE.id)}, where the Squirrel.Windows Setup stub stores its bundle`,
          offset: first.offset,
          bytes: first.bytes,
        };
      else
        limitations.push(
          SQUIRREL_SETUP_LIMITATIONS.resourceNotZip(first.offset),
        );
    }
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError) || cause.kind === "limit")
      throw cause;
    limitations.push(
      SQUIRREL_SETUP_LIMITATIONS.resourceUnknown(cause.failure.detail),
    );
  }
  let overlay: SquirrelSetupPayload | undefined;
  try {
    const layout = computePeOverlay(
      headerFacts,
      source.size,
      image.pe_data_directories[4],
    );
    const range = layout.ranges.find((candidate) => candidate.role === "other");
    if (range !== undefined && range.size >= 4) {
      const head = await read(range.offset, 4);
      if (head !== undefined && hasZipSignature(head))
        overlay = {
          location: "overlay",
          foundBy:
            "ZIP local header at the start of the PE overlay, after the image's last section",
          offset: range.offset,
          bytes: range.size,
        };
    }
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError) || cause.kind === "limit")
      throw cause;
    limitations.push(
      SQUIRREL_SETUP_LIMITATIONS.overlayUnknown(cause.failure.detail),
    );
  }
  if (resource !== undefined && overlay !== undefined)
    limitations.push(SQUIRREL_SETUP_LIMITATIONS.overlayBesideResource);
  return { imageFormat, payload: resource ?? overlay, limitations };
};
