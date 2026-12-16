import { BinaryReader } from "../../domain/binaryContainer.js";
import type { PeImage } from "../../domain/native/peImage.js";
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

/** Select the last valid header with a compact, size-bounded offset index. */
const findRichHeader = (reader: BinaryReader, end: number) => {
  const validStart = (at: number): boolean => {
    const key = (reader.u32(at) ^ DANS) >>> 0;
    return (
      reader.u32(at + 4) === key &&
      reader.u32(at + 8) === key &&
      reader.u32(at + 12) === key
    );
  };
  const counts = [0, 0];
  let sawRich = false;
  for (let at = 0x40; at + 8 <= end; at += 4) {
    if (reader.u32(at) === RICH) sawRich = true;
    if (at + 16 <= end && validStart(at)) counts[(at & 4) >>> 2]!++;
  }
  let header: { dans: number; rich: number; key: number } | undefined;
  if (!sawRich || counts[0]! + counts[1]! === 0) return { sawRich, header };

  // Valid starts are at least 12 bytes apart. Eight bytes per start keeps
  // the index below the stub size, avoiding one heap object per candidate.
  // Separate alignment lanes keep the intervening records eight-byte aligned.
  const starts = [
    new BigUint64Array(counts[0]!),
    new BigUint64Array(counts[1]!),
  ];
  const cursors = [0, 0];
  for (let at = 0x40; at + 16 <= end; at += 4) {
    if (!validStart(at)) continue;
    const lane = (at & 4) >>> 2;
    const key = (reader.u32(at) ^ DANS) >>> 0;
    starts[lane]![cursors[lane]!++] = (BigInt(key) << 32n) | BigInt(at);
  }
  starts[0]!.sort();
  starts[1]!.sort();
  for (let at = 0x40; at + 8 <= end; at += 4) {
    if (reader.u32(at) !== RICH || at < 0x50) continue;
    const key = reader.u32(at + 4);
    const index = starts[(at & 4) >>> 2]!;
    const last = (BigInt(key) << 32n) | BigInt(at - 16);
    let lo = 0;
    let hi = index.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (index[mid]! <= last) lo = mid + 1;
      else hi = mid;
    }
    if (lo === 0) continue;
    const match = index[lo - 1]!;
    if (Number(match >> 32n) === key)
      header = { dans: Number(match & 0xffffffffn), rich: at, key };
  }
  return { sawRich, header };
};

/** XOR-decoded Rich header records between the DOS stub and the PE header. */
const readRichHeader = (
  bytes: Buffer,
  peHeaderOffset: number,
  sink: ProvenanceFindingSink,
): ProvenanceStatus => {
  const reader = new BinaryReader(bytes, true, "pe");
  const { sawRich, header } = findRichHeader(reader, peHeaderOffset);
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
  layout: Pick<PeImage, "pe_optional_header_file_offset">,
  sink: ProvenanceFindingSink,
): { readonly linker: ProvenanceStatus; readonly rich: ProvenanceStatus } => {
  return {
    linker: readLinkerVersion(
      bytes,
      layout.pe_optional_header_file_offset,
      sink,
    ),
    rich: readRichHeader(
      bytes,
      layout.pe_optional_header_file_offset - 24,
      sink,
    ),
  };
};
