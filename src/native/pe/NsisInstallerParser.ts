import {
  findNsisFirstHeaderOffset,
  NSIS_FORMAT,
  NSIS_INSTALLER_LIMITATIONS,
  readNsisFirstHeader,
  type NsisInstaller,
} from "../../domain/native/nsisInstaller.js";
import {
  readPeImage,
  type PeImageSection,
} from "../../domain/native/peImage.js";
import {
  computePeOverlay,
  type PeOverlaySectionInput,
} from "../../domain/native/peOverlay.js";
import { unrecognizedInput } from "../../domain/parseFailure.js";

/** Project the shared PE owner's declared section facts onto overlay inputs. */
function* overlaySections(
  sections: readonly PeImageSection[],
): Generator<PeOverlaySectionInput, void, undefined> {
  for (const [index, section] of sections.entries())
    yield {
      index,
      name: section.name,
      pointerToRawData: section.raw_offset,
      sizeOfRawData: section.raw_size,
      characteristics: section.characteristics,
    };
}

/**
 * Locate the NSIS first header in the bytes after one PE image and report
 * what it and the start of the header block declare. A file with no overlay
 * or no first header is `unrecognized`; one whose lengths leave the file is
 * `truncated` or `malformed`.
 */
export const parseNsisInstaller = (
  bytes: Buffer,
  artifact: NsisInstaller["artifact"],
): NsisInstaller => {
  const image = readPeImage(bytes, "headers");
  const layout = computePeOverlay(
    {
      sizeOfHeaders: image.pe_size_of_headers,
      sectionAlignment: image.pe_section_alignment,
      fileAlignment: image.pe_file_alignment,
      sections: overlaySections(image.sections),
    },
    bytes.length,
    image.pe_data_directories[4],
  );
  const offset = findNsisFirstHeaderOffset(bytes, layout.image_end);
  if (offset === undefined)
    throw unrecognizedInput(
      NSIS_FORMAT,
      layout.present
        ? "No NSIS first header follows the PE image"
        : "The PE image has no overlay",
    );
  const header = readNsisFirstHeader(bytes, offset);
  const { offset: first_header_offset, ...facts } = header;
  return {
    artifact,
    format: image.bits === 64 ? "pe32-plus" : "pe32",
    machine: image.pe_machine,
    image_end: layout.image_end,
    first_header_offset,
    ...facts,
    trailing_bytes: bytes.length - header.data_end,
    header_anomalies: [...image.pe_header_anomalies],
    limitations: [...NSIS_INSTALLER_LIMITATIONS],
  };
};
