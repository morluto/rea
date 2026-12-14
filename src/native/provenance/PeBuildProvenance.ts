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

/** Select the last structurally valid header in one pass over the DOS stub. */
const findRichHeader = (reader: BinaryReader, end: number) => {
  const starts = [
    new Map<number, number>(),
    new Map<number, number>(),
  ] as const;
  let sawRich = false;
  let header: { dans: number; rich: number; key: number } | undefined;
  for (let at = 0x40; at + 8 <= end; at += 4) {
    // Register only starts whose complete padding precedes this candidate.
    const dans = at - 16;
    if (dans >= 0x40) {
      const key = (reader.u32(dans) ^ DANS) >>> 0;
      if (
        reader.u32(dans + 4) === key &&
        reader.u32(dans + 8) === key &&
        reader.u32(dans + 12) === key
      )
        starts[(dans & 4) >>> 2]!.set(key, dans);
    }
    if (reader.u32(at) !== RICH) continue;
    sawRich = true;
    const key = reader.u32(at + 4);
    const dansStart = starts[(at & 4) >>> 2]!.get(key);
    if (dansStart !== undefined) header = { dans: dansStart, rich: at, key };
  }
  return { sawRich, header };
};

/** XOR-decoded Rich header records between the DOS stub and the PE header. */
const readRichHeader = (
  bytes: Buffer,
  sink: ProvenanceFindingSink,
): ProvenanceStatus => {
  const reader = new BinaryReader(bytes, true, "pe");
  const { sawRich, header } = findRichHeader(
    reader,
    Math.min(reader.u32(0x3c), bytes.length),
  );
  if (header === undefined)
    return provenanceStatus(
      "pe_rich_header",
      sawRich ? "malformed" : "absent",
      sawRich
        ? "No Rich marker has a matching DanS header, zero padding and whole records."
        : null,
    );
  const { dans, rich, key } = header;
  const first = dans + 16;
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
