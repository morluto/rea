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

/** Every aligned "Rich" marker between the DOS header and `end`, in file order. */
function* richMarkers(reader: BinaryReader, end: number): Generator<number> {
  for (let at = 0x40; at + 8 <= end; at += 4)
    if (reader.u32(at) === RICH) yield at;
}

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
  // A custom DOS stub may contain the text "Rich" before the real header, so
  // the header is the first marker with a matching DanS start and whole
  // 8-byte records, not simply the first marker.
  let candidates = 0;
  let header: { rich: number; key: number; first: number } | undefined;
  for (const rich of richMarkers(
    reader,
    Math.min(reader.u32(0x3c), bytes.length),
  )) {
    candidates += 1;
    const key = reader.u32(rich + 4);
    const dans = findDansMarker(reader, rich, key);
    const first = dans + 16;
    if (dans !== -1 && first <= rich && (rich - first) % 8 === 0) {
      header = { rich, key, first };
      break;
    }
  }
  if (candidates === 0) return provenanceStatus("pe_rich_header", "absent");
  if (header === undefined)
    return provenanceStatus(
      "pe_rich_header",
      "malformed",
      "A Rich marker is present, but none has a matching DanS start and whole 8-byte records.",
    );
  const { rich, key, first } = header;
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
