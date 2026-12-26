import type { PrefixedByteSource } from "../byteSource.js";
import { joinCoverageStatus, type CoverageStatus } from "../coverage.js";
import { readPeImageFromReader } from "../native/peImage.js";
import {
  computePeOverlay,
  peOverlayHeaderFacts,
  peSectionExtendsImage,
} from "../native/peOverlay.js";
import { MAX_INSPECT_PE_DIRECTORY_ENTRIES } from "../native/peResources.js";
import { ParseFailureError, truncatedInput } from "../parseFailure.js";
import { locatePeResourcePayloads } from "../pe/peResourceLayout.js";
import { hasZipSignature } from "../zipPackageFormat.js";
import { SQUIRREL_SETUP_RESOURCE } from "./squirrelPackage.js";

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

export interface SquirrelSetupPayload {
  readonly location: "resource" | "overlay";
  readonly foundBy: string;
  readonly offset: number;
  readonly bytes: number;
}

export const locateSquirrelSetupPayload = async (
  source: PrefixedByteSource,
): Promise<{
  readonly imageFormat: "pe32" | "pe32-plus";
  readonly payload: SquirrelSetupPayload | undefined;
  readonly coverage: CoverageStatus;
  readonly limitations: readonly string[];
}> => {
  const limitations: string[] = [];
  const gaps: CoverageStatus[] = [];
  const image = await readPeImageFromReader(
    { size: source.size, prefix: source.prefix, readRange: source.readRange },
    "headers",
  );
  const imageFormat = image.bits === 64 ? "pe32-plus" : "pe32";
  const headerFacts = peOverlayHeaderFacts(image);
  for (const section of headerFacts.sections)
    if (
      peSectionExtendsImage(section.sizeOfRawData, section.characteristics) &&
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
      "complete",
    );
    const first = ranges[0];
    if (ranges.length > 1) {
      gaps.push("partial");
      limitations.push(
        SQUIRREL_SETUP_LIMITATIONS.multipleResourceLanguages(ranges.length),
      );
    }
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
    gaps.push("unknown");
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
    gaps.push("unknown");
    limitations.push(
      SQUIRREL_SETUP_LIMITATIONS.overlayUnknown(cause.failure.detail),
    );
  }
  if (resource !== undefined && overlay !== undefined) {
    gaps.push("partial");
    limitations.push(SQUIRREL_SETUP_LIMITATIONS.overlayBesideResource);
  }
  return {
    imageFormat,
    payload: resource ?? overlay,
    coverage: joinCoverageStatus(["complete", ...gaps]),
    limitations,
  };
};
