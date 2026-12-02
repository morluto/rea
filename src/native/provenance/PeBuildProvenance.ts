import { BinaryReader } from "../../domain/binaryContainer.js";
import { readPeImage } from "../../domain/native/peImage.js";
import {
  provenanceStatus,
  type ProvenanceFindingSink,
  type ProvenanceStatus,
} from "./ProvenanceFindingSink.js";

const RICH = 0x68636952; // "Rich"
const DANS = 0x536e6144; // "DanS"

const readLinkerVersion = (
  bytes: Buffer,
  optionalHeader: number,
  sink: ProvenanceFindingSink,
): ProvenanceStatus => {
  const at = optionalHeader + 2;
  if (at + 2 > bytes.length)
    return provenanceStatus(
      "pe_linker_version",
      "malformed",
      "The optional header is truncated before the linker version.",
    );
  const version = `${String(bytes[at] ?? 0)}.${String(bytes[at + 1] ?? 0)}`;
  sink.add({
    kind: "linker",
    source: "pe_linker_version",
    name: "PE optional header linker version",
    version,
    value: version,
    meaning: null,
    confidence: "observed",
    basis:
      "IMAGE_OPTIONAL_HEADER MajorLinkerVersion/MinorLinkerVersion (any linker may set it)",
    location: { offset: at, bytes: 2 },
  });
  return provenanceStatus("pe_linker_version", "read");
};

/**
 * The last aligned "Rich" marker before `end`. The linker writes the Rich
 * header after the DOS stub, so "Rich" text inside a custom stub comes before
 * it; taking the last marker keeps the search to one backward pass.
 */
const lastRichMarker = (reader: BinaryReader, end: number): number => {
  if (end < 0x40 + 8) return -1;
  for (let at = 0x40 + ((end - 8 - 0x40) & ~3); at >= 0x40; at -= 4)
    if (reader.u32(at) === RICH) return at;
  return -1;
};

const findDansMarker = (
  reader: BinaryReader,
  rich: number,
  key: number,
): number => {
  for (let at = rich - 4; at >= 0x40; at -= 4)
    if ((reader.u32(at) ^ key) >>> 0 === DANS) return at;
  return -1;
};

/** XOR-decoded Rich header records between the DOS stub and the PE header. */
const readRichHeader = (
  bytes: Buffer,
  sink: ProvenanceFindingSink,
): ProvenanceStatus => {
  const reader = new BinaryReader(bytes, true, "pe");
  // One backward pass for the marker and one for its DanS start, so the work
  // is linear in the DOS stub however many "Rich" words it holds.
  const rich = lastRichMarker(reader, Math.min(reader.u32(0x3c), bytes.length));
  if (rich === -1) return provenanceStatus("pe_rich_header", "absent");
  const key = reader.u32(rich + 4);
  const dans = findDansMarker(reader, rich, key);
  if (dans === -1)
    return provenanceStatus(
      "pe_rich_header",
      "malformed",
      "The last Rich marker before the PE header has no matching DanS start.",
    );
  const first = dans + 16;
  if (first > rich || (rich - first) % 8 !== 0)
    return provenanceStatus(
      "pe_rich_header",
      "malformed",
      "Rich header entries are not whole 8-byte records.",
    );
  for (let at = first; at < rich; at += 8) {
    const compid = (reader.u32(at) ^ key) >>> 0;
    const count = (reader.u32(at + 4) ^ key) >>> 0;
    const product = (compid >>> 16).toString(16).padStart(4, "0");
    sink.add({
      kind: "toolchain_record",
      source: "pe_rich_header",
      name: "Rich header entry",
      version: null,
      value: `product_id=0x${product} build=${String(compid & 0xffff)} count=${String(count)}`,
      meaning: null,
      confidence: "observed",
      basis:
        "PE Rich header (XOR-decoded product id, build number, object count)",
      location: { offset: at, bytes: 8 },
    });
  }
  return provenanceStatus("pe_rich_header", "read");
};

/** PE linker version and Rich header of one PE32/PE32+ image. */
export const readPeProvenance = (
  bytes: Buffer,
  sink: ProvenanceFindingSink,
): { readonly linker: ProvenanceStatus; readonly rich: ProvenanceStatus } => {
  const pe = readPeImage(bytes);
  return {
    linker: readLinkerVersion(bytes, pe.pe_optional_header_file_offset, sink),
    rich: readRichHeader(bytes, sink),
  };
};
