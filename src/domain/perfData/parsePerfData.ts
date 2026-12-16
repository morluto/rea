import {
  hasTruncatedPerfDataMagic,
  perfDataByteOrder,
} from "./perfDataFormat.js";
import { BinaryReader } from "../binaryContainer.js";
import { ok, type Result } from "../result.js";
import { sha256Hex } from "../../kernel/sha256Hex.js";
import {
  PERF_DATA_DEFAULT_MAX_IDENTIFIERS,
  PERF_DATA_MAX_IDENTIFIERS,
  PERF_DATA_MAX_EVENTS,
  type PerfData,
  type PerfDataArtifact,
  type PerfEvent,
} from "./perfData.js";

/** The native format BinaryReader names in any failure it raises. */
const PERF_DATA_READER_FORMAT = "perf-data";

/**
 * `struct perf_file_header` (tools/perf/util/header.h):
 *   u64 magic, u64 size, u64 attr_size,
 *   perf_file_section attrs, data, event_types,
 *   unsigned long adds_features[HEADER_FEAT_BITS / BITS_PER_LONG].
 * Little- and big-endian recordings share the field order and differ only in
 * byte order, so one reader with an explicit endianness covers both.
 */
/** Offset of `size`; the header extent is the writer's own `sizeof(header)`. */
const HEADER_SIZE_FIELD = 0x08;
/** `sizeof(perf_file_header)` up to (not including) `adds_features`. */
const HEADER_BYTES_WITHOUT_FEATURES = 0x48;
/** `sizeof(perf_file_header)` with a 256-bit feature bitmap. */
const HEADER_BYTES_WITH_FEATURES = 0x68;
const ATTR_SIZE_FIELD = 0x10;
const ATTRS_SECTION_FIELD = 0x18;
const DATA_SECTION_FIELD = 0x28;
const EVENT_TYPES_SECTION_FIELD = 0x38;

/**
 * `struct perf_event_attr` common prefix. Fields past the common prefix depend
 * on the selected `type`, so only the part every event shares is read.
 */
const ATTR_TYPE_OFFSET = 0x00;
const ATTR_SIZE_OFFSET = 0x04;
const ATTR_CONFIG_OFFSET = 0x08;
const ATTR_SAMPLE_PERIOD_OFFSET = 0x10;
const ATTR_SAMPLE_TYPE_OFFSET = 0x18;
const ATTR_READ_FORMAT_OFFSET = 0x20;
const ATTR_FLAGS_OFFSET = 0x28;
/**
 * `PERF_ATTR_SIZE_VER0` is 64 bytes; `perf_event_attr.size` below that cannot
 * describe an event, and no later version shortened it.
 */
const ATTR_SIZE_MIN = 64;
/** Bit 10 of the little-endian flag word is `freq`: sample_period is a frequency. */
const ATTR_FLAG_FREQ = 0x400n;
/**
 * `attr_size` is `sizeof(struct perf_event_attr) + sizeof(perf_file_section)`:
 * each entry ends with the offset/size of that event's id array.
 */
const PERF_FILE_SECTION_BYTES = 16;

type Diagnostic = Omit<PerfData["diagnostics"][number], "diagnostic_id">;

interface DecodeState {
  /** Binds every derived fact id to the recording it was read from. */
  readonly recording: string;
  readonly events: PerfEvent[];
  readonly diagnostics: Diagnostic[];
  readonly maxEvents: number;
  readonly maxIdentifiers: number;
  identifierLimitReported: boolean;
  eventLimitReported: boolean;
  /** Some input was left unexamined; an informational diagnostic is not that. */
  incomplete: boolean;
  /** Identifiers read so far; an unusable section leaves a group's count unknown. */
  identifiers: number;
  /** False once any entry's ids section could not be read as declared. */
  identifiersPresent: boolean;
}

const digest = (prefix: string, ...parts: (string | number)[]) =>
  `${prefix}_${sha256Hex(parts.join("\u0000"))}`;

// A section can own in-file bytes even when its size is too large to report.
// Keep exact half-open ranges for ownership, including the end of a u64 extent.
interface Extent {
  readonly start: bigint;
  readonly end: bigint;
}

const overlapsOwned = (section: Extent, owners: readonly Extent[]): boolean =>
  section.start < section.end &&
  owners.some(
    (owner) =>
      owner.start < owner.end &&
      section.start < owner.end &&
      owner.start < section.end,
  );

const diagnose = (
  state: DecodeState,
  ordinal: number | null,
  code: Diagnostic["code"],
  message: string,
  limit?: Diagnostic["limit"],
): void => {
  if (code !== "empty-attribute-section") state.incomplete = true;
  // Each admitted event produces at most one ID diagnostic. The header, its
  // 256 feature bits and a single stop reason bound the remaining diagnostics.
  state.diagnostics.push({
    ordinal,
    code,
    message,
    ...(limit === undefined ? {} : { limit }),
  });
};

const safeInteger = (value: bigint): number | null =>
  value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);

/**
 * `perf_event_attr` stores `freq` and its siblings in a C bitfield. A
 * big-endian host allocates those bits from the high end of the 64-bit word
 * and `perf` reorders them with `swap_bitfield` on read, so bit 10 is `freq`
 * only in the little-endian word the on-disk layout is defined around. The raw
 * big-endian word has to be mirrored before the same mask applies.
 */
const flagBitSet = (flags: bigint, little: boolean): boolean => {
  const word = little ? flags : swapBitfield(flags);
  return (word & ATTR_FLAG_FREQ) !== 0n;
};

const swapBitfield = (word: bigint): bigint => {
  let swapped = 0n;
  for (let bit = 0n; bit < 64n; bit += 1n)
    if (((word >> bit) & 1n) === 1n) swapped |= 1n << (63n - bit);
  return swapped;
};

/** A zero extent the parser reports when it never trusted a section header. */
const INERT_SECTION: Section = { offset: 0, size: 0, within_file: false };

type Section = PerfData["data_section"];
type InFileSection = Extract<Section, { within_file: true }>;
type ExactSection = Section & { offset: number; size: number };
const exact = (section: Section): section is ExactSection =>
  section.offset !== null && section.size !== null;

// The complete descriptor lies in an admitted header, entry or feature table.
const sectionAt = (
  read: BinaryReader,
  field: number,
): Extent & { report: Section } => {
  const start = read.word(field, 64);
  const size = read.word(field + 8, 64);
  const end = start + size;
  return {
    start,
    end,
    report:
      end <= BigInt(read.bytes.length)
        ? { offset: Number(start), size: Number(size), within_file: true }
        : {
            offset: safeInteger(start),
            size: safeInteger(size),
            within_file: false,
          },
  };
};

/** Reserve the descriptor table and its payload extents without reading payloads. */
const featureSections = (
  read: BinaryReader,
  data: Extent,
  state: DecodeState,
): readonly Extent[] | undefined => {
  let count = 0;
  for (const byte of read.bytes.subarray(
    HEADER_BYTES_WITHOUT_FEATURES,
    HEADER_BYTES_WITH_FEATURES,
  ))
    for (let bits = byte; bits !== 0; bits &= bits - 1) count++;
  if (count === 0) return [];
  // A nonempty descriptor table still needs the end of the data section.
  const table = {
    start: data.end,
    end: data.end + BigInt(count * PERF_FILE_SECTION_BYTES),
  };
  if (table.end > BigInt(read.bytes.length)) {
    diagnose(
      state,
      null,
      "invalid-feature-section",
      "The feature descriptor table does not fit the file; its payload ownership could not be established.",
    );
    return undefined;
  }
  const owners: Extent[] = [table];
  for (
    let field = Number(table.start);
    field < Number(table.end);
    field += PERF_FILE_SECTION_BYTES
  ) {
    const section = sectionAt(read, field);
    if (!section.report.within_file)
      diagnose(
        state,
        null,
        "invalid-feature-section",
        "A feature payload extent exceeds the file size.",
      );
    owners.push(section);
  }
  return owners;
};

/**
 * Walks the attribute section. Each entry is `attr_size` bytes: a
 * `perf_event_attr` followed by the `perf_file_section` locating its ids.
 */
const readEvents = (
  read: BinaryReader,
  state: DecodeState,
  section: InFileSection,
  stride: number,
  // Ranges the header already owns. An ids extent inside one of them would
  // decode those bytes as identifiers, so it is rejected instead.
  ownedSections: readonly Extent[],
): void => {
  const end = section.offset + section.size;
  let cursor = section.offset;
  while (cursor < end) {
    if (state.events.length >= state.maxEvents) {
      if (!state.eventLimitReported)
        diagnose(
          state,
          null,
          "event-limit-reached",
          `Stopped at max_events=${state.maxEvents}; later event attributes are not listed.`,
          {
            control_kind: "parameter",
            parameter: "max_events",
            effective_value: state.maxEvents,
            unit: "count",
            minimum: 1,
            maximum: PERF_DATA_MAX_EVENTS,
            default_value: PERF_DATA_MAX_EVENTS,
            applies_at: "next_call",
          },
        );
      state.eventLimitReported = true;
      // The unread entries can carry identifiers this pass never saw, so the
      // retained list is a prefix, not the recording's identifier inventory.
      // Leaving `identifiersPresent` set would publish "identifiers are here"
      // alongside a count that only covers the retained prefix.
      state.identifiersPresent = false;
      return;
    }
    if (cursor + stride > end) {
      diagnose(
        state,
        null,
        "truncated-event-attribute",
        `The attribute section contains ${end - cursor} of ${stride} bytes for the entry at ${cursor}. The incomplete entry was not read.`,
      );
      // The walk stopped early: later entries can carry identifiers this pass
      // never saw, so the retained list is a prefix rather than the inventory.
      state.identifiersPresent = false;
      return;
    }
    const declared = read.u32(cursor + ATTR_SIZE_OFFSET);
    if (
      declared < ATTR_SIZE_MIN ||
      declared + PERF_FILE_SECTION_BYTES > stride
    ) {
      diagnose(
        state,
        null,
        "unsupported-attribute-size",
        `The entry at ${cursor} declares a ${declared}-byte attribute, which cannot fit the ${stride}-byte stride.`,
      );
      // Same early stop as a truncated entry: the entries behind this one were
      // never examined, so the identifier inventory stays incomplete.
      state.identifiersPresent = false;
      return;
    }
    const ordinal = state.events.length;
    const idsExtent = sectionAt(
      read,
      cursor + stride - PERF_FILE_SECTION_BYTES,
    );
    const ids = idsExtent.report;
    const idsList: number[] = [];
    let idsTruncated = false;
    if (!exact(ids)) {
      diagnose(
        state,
        ordinal,
        "invalid-ids-section",
        `The ids section at entry ${cursor} has an offset or size exceeding Number.MAX_SAFE_INTEGER.`,
      );
      if (ids.size !== 0) state.identifiersPresent = false;
    } else {
      // The writer places the id arrays outside the attribute entries, so an
      // offset inside the entry is not required; containment in the file is.
      const overlaps = overlapsOwned(idsExtent, ownedSections);
      const invalidExtent = ids.size % 8 !== 0 || !ids.within_file;
      if (overlaps) {
        // Entries may share one ids extent, which stays legitimate, but bytes
        // the header already assigned to the header, attributes, data or event
        // types are not an identifier array.
        diagnose(
          state,
          ordinal,
          "invalid-ids-section",
          `The entry at ${cursor} declares ids at ${ids.offset} for ${ids.size} bytes, which overlaps a section the header already owns.`,
        );
      } else if (invalidExtent) {
        diagnose(
          state,
          ordinal,
          "invalid-ids-section",
          `The entry at ${cursor} declares ids at ${ids.offset} for ${ids.size} bytes, which is not a whole number of in-file identifiers.`,
        );
      } else {
        // Entries can all point at one large extent, so the retained identifier
        // count is bounded independently of the file and event allowances.
        for (let at = ids.offset; at < ids.offset + ids.size; at += 8) {
          if (state.identifiers >= state.maxIdentifiers) {
            idsTruncated = true;
            state.identifiersPresent = false;
            if (!state.identifierLimitReported) {
              state.identifierLimitReported = true;
              diagnose(
                state,
                ordinal,
                "identifier-inventory-truncated",
                `Stopped retaining identifiers at max_identifiers=${state.maxIdentifiers}.`,
                {
                  control_kind: "parameter",
                  parameter: "max_identifiers",
                  effective_value: state.maxIdentifiers,
                  unit: "count",
                  minimum: 1,
                  maximum: PERF_DATA_MAX_IDENTIFIERS,
                  default_value: PERF_DATA_DEFAULT_MAX_IDENTIFIERS,
                  applies_at: "next_call",
                },
              );
            }
            break;
          }
          const id = safeInteger(read.word(at, 64));
          // An identifier above a safe integer is still an identifier; stopping
          // here silently would publish a shorter extent as the whole one.
          if (id === null) {
            diagnose(
              state,
              ordinal,
              "unsafe-identifier",
              `The identifier at ${at} exceeds Number.MAX_SAFE_INTEGER, so this and later identifiers in the extent were not retained.`,
            );
            idsTruncated = true;
            state.identifiersPresent = false;
            break;
          }
          idsList.push(id);
          state.identifiers++;
        }
      }
      // An extent that was rejected rather than decoded leaves this group's
      // identifiers unknown, the same as one that is not a whole number of
      // identifiers, so the summary cannot report a complete inventory.
      if (ids.size > 0 && (invalidExtent || overlaps))
        state.identifiersPresent = false;
    }
    const flags = read.word(cursor + ATTR_FLAGS_OFFSET, 64);
    state.events.push({
      event_id: digest("perf_event", state.recording, section.offset, cursor),
      ordinal,
      type: read.u32(cursor + ATTR_TYPE_OFFSET),
      config: safeInteger(read.word(cursor + ATTR_CONFIG_OFFSET, 64)),
      sample_type: safeInteger(read.word(cursor + ATTR_SAMPLE_TYPE_OFFSET, 64)),
      read_format: safeInteger(read.word(cursor + ATTR_READ_FORMAT_OFFSET, 64)),
      sample_period: safeInteger(
        read.word(cursor + ATTR_SAMPLE_PERIOD_OFFSET, 64),
      ),
      sample_freq: flagBitSet(flags, read.little),
      attr_bytes: declared,
      ids_section: ids,
      ids: idsList,
      ids_truncated: idsTruncated,
      file_offset: cursor,
    });
    cursor += stride;
  }
};

const coverage = (complete: boolean): PerfData["source_coverage"] => ({
  scope: "header-and-event-attributes",
  status: complete ? "complete-within-scope" : "partial",
  features: "not-decoded",
  sample_records: "not-decoded",
  sample_attribution: "not-derived",
  callchains: "not-decoded",
  symbols: "not-resolved",
  build_ids: "not-decoded",
  network: "not-contacted",
});

const LIMITATIONS = [
  "Only the file header, its two data sections and the event attribute entries are inventoried; feature payloads and sample records are not decoded in this step.",
  "Sample periods and frequencies are the declared sampling settings, not an execution count, CPU time, or proof that the target ran.",
  "Callchains, sampled instruction addresses, module build identities and symbol names are absent; resolved functions require a later step.",
];

/**
 * A recording whose magic was not found: the byte order, header extent and
 * stride were never observed, so each stays unknown instead of naming the
 * layout the caller happened to expect.
 */
const noHeaderRecording = (
  artifact: PerfDataArtifact,
  diagnostics: Diagnostic[],
): PerfData => ({
  recording_id: digest("perf_data", artifact.sha256),
  format: "perf-data",
  artifact,
  file_header: {
    // A file that failed the magic check stated no layout, so reporting the
    // expected magic here would pair a rejection with a value never observed.
    magic: null,
    byte_order: null,
    header_bytes: null,
    attribute_bytes: null,
    feature_bitmap: null,
  },
  attribute_section: INERT_SECTION,
  data_section: INERT_SECTION,
  events: [],
  diagnostics: withIds(diagnostics, artifact.sha256, 0, 0),
  summary: {
    events: 0,
    identifiers: 0,
    identifiers_present: false,
    diagnostics: diagnostics.length,
  },
  source_coverage: coverage(false),
  limitations: LIMITATIONS,
});

/**
 * A recording whose header was read but whose sections were not walked: the
 * magic and byte order are kept, and the extents are stated as 0 because this
 * inventory published no attribute or data section from them.
 */
const emptyRecording = (
  artifact: PerfDataArtifact,
  diagnostics: Diagnostic[],
  byteOrder: "little-endian" | "big-endian",
): PerfData => ({
  ...noHeaderRecording(artifact, diagnostics),
  file_header: {
    magic: "PERFILE2",
    byte_order: byteOrder,
    header_bytes: 0,
    attribute_bytes: 0,
    feature_bitmap: "absent",
  },
});

/**
 * Every fact id is bound to the recording it was read from. Two different
 * recordings can hold identical attribute sections — the same ordinary
 * event layout at the same offsets — so hashing offsets alone would give
 * their events the same id and alias unrelated facts across artifacts.
 */
const withIds = (
  diagnostics: readonly Diagnostic[],
  recording: string,
  maxEvents: number,
  maxIdentifiers: number,
) =>
  diagnostics.map((entry, index) => ({
    ...entry,
    diagnostic_id: digest(
      "perf_diagnostic",
      recording,
      maxEvents,
      maxIdentifiers,
      index,
      entry.code,
    ),
  }));

export const parsePerfData = (
  bytes: Buffer,
  artifact: PerfDataArtifact,
  options: { readonly maxEvents: number; readonly maxIdentifiers: number },
): Result<PerfData, never> => {
  const state: DecodeState = {
    recording: artifact.sha256,
    events: [],
    diagnostics: [],
    maxEvents: options.maxEvents,
    maxIdentifiers: options.maxIdentifiers,
    identifierLimitReported: false,
    eventLimitReported: false,
    incomplete: false,
    identifiers: 0,
    identifiersPresent: true,
  };
  const little = perfDataByteOrder(bytes);
  if (little === null) {
    // A file cut short inside the magic is a damaged recording, not unrelated
    // input: reporting it as a wrong format sends callers looking at the wrong
    // thing, so the truncation wins when the bytes present all match.
    const truncatedMagic = hasTruncatedPerfDataMagic(bytes);
    diagnose(
      state,
      null,
      truncatedMagic ? "truncated-header" : "not-a-perf-data-file",
      truncatedMagic
        ? `The file ends after ${bytes.length} of the 8 magic bytes, so its sections were not read.`
        : "The file does not start with the PERFILE2 magic in either byte order.",
    );
    return ok(noHeaderRecording(artifact, state.diagnostics));
  }
  const read = new BinaryReader(bytes, little, PERF_DATA_READER_FORMAT);
  const order = little ? "little-endian" : "big-endian";
  const headerSizePresent = bytes.length >= HEADER_SIZE_FIELD + 8;
  const headerBytes = headerSizePresent
    ? safeInteger(read.word(HEADER_SIZE_FIELD, 64))
    : null;
  const headerUnrepresentable = headerSizePresent && headerBytes === null;
  const headerTruncated =
    !headerSizePresent || (headerBytes !== null && bytes.length < headerBytes);
  if (
    headerTruncated ||
    (headerBytes !== HEADER_BYTES_WITHOUT_FEATURES &&
      headerBytes !== HEADER_BYTES_WITH_FEATURES)
  ) {
    diagnose(
      state,
      null,
      headerTruncated ? "truncated-header" : "unsupported-header",
      !headerSizePresent
        ? `The file ends before its ${HEADER_SIZE_FIELD + 8}-byte header size field, so its sections were not read.`
        : headerUnrepresentable
          ? "The header size exceeds Number.MAX_SAFE_INTEGER, so the declared layout cannot be compared and its sections were not read."
          : headerTruncated
            ? `The header declares ${headerBytes} bytes but the file ends at ${bytes.length}, so its sections were not read.`
            : `The header declares ${headerBytes} bytes; this inventory accepts the ${HEADER_BYTES_WITHOUT_FEATURES}- and ${HEADER_BYTES_WITH_FEATURES}-byte layouts.`,
    );
    return ok(emptyRecording(artifact, state.diagnostics, order));
  }
  const rawStride = safeInteger(read.word(ATTR_SIZE_FIELD, 64));
  // A present-but-unrepresentable field stays unknown instead of becoming the
  // zero-byte stride a different diagnostic would report.
  const stride = rawStride ?? 0;
  // The stride is a header fact independent of the section extents below, so
  // report it before any extent branch can return early; otherwise a rejected
  // attribute extent hides that the recorded stride itself is unreadable.
  if (rawStride === null)
    diagnose(
      state,
      null,
      "unsafe-attribute-size",
      `The attribute entry stride exceeds Number.MAX_SAFE_INTEGER, so the recorded value cannot be represented and the events were not read.`,
    );
  // A representable stride that cannot hold an attribute and its ids section is
  // a header fact too, so it is reported before any extent branch can return
  // early; otherwise a rejected attribute extent hides that the stride itself
  // is unusable.
  const strideFitsEntry =
    rawStride !== null && stride >= ATTR_SIZE_MIN + PERF_FILE_SECTION_BYTES;
  if (rawStride !== null && !strideFitsEntry)
    diagnose(
      state,
      null,
      "unsupported-attribute-size",
      `The attribute entry stride is ${stride} bytes, which cannot hold an attribute and its ids section.`,
    );
  const attributes = sectionAt(read, ATTRS_SECTION_FIELD);
  const attributeSection = attributes.report;
  const data = sectionAt(read, DATA_SECTION_FIELD);
  if (!exact(attributeSection) || !exact(data.report))
    diagnose(
      state,
      null,
      "unsafe-section-extent",
      "An attribute or data section field exceeds Number.MAX_SAFE_INTEGER.",
    );
  const eventTypes = sectionAt(read, EVENT_TYPES_SECTION_FIELD);
  if (!exact(eventTypes.report))
    diagnose(
      state,
      null,
      "unsafe-section-extent",
      "The event-types section extent exceeds Number.MAX_SAFE_INTEGER.",
    );
  const features =
    headerBytes === HEADER_BYTES_WITH_FEATURES
      ? featureSections(read, data, state)
      : [];
  const attributeConflicts = [
    { kind: "event-types", ranges: [eventTypes] },
    { kind: "data", ranges: [data] },
    { kind: "feature", ranges: features ?? [] },
  ].find(({ ranges }) => overlapsOwned(attributes, ranges));
  // Do not publish events whose bytes are assigned to another section or whose
  // feature ownership is undecidable. An empty extent owns no bytes.
  if (!exact(attributeSection)) {
    if (attributeSection.size !== 0) state.identifiersPresent = false;
  } else if (attributeSection.size === 0 && attributeSection.within_file) {
    diagnose(
      state,
      null,
      "empty-attribute-section",
      "The attribute section is empty; the recording states no events.",
    );
  } else if (!attributeSection.within_file) {
    diagnose(
      state,
      null,
      "invalid-attribute-section",
      `The attribute section declares bytes ${attributes.start}..${attributes.end}, past the ${bytes.length}-byte file.`,
    );
    if (attributeSection.size > 0) state.identifiersPresent = false;
  } else if (attributeSection.offset < headerBytes) {
    diagnose(
      state,
      null,
      "header-attribute-overlap",
      `The attribute section declares bytes ${attributes.start}..${attributes.end} inside the ${String(headerBytes)}-byte file header, so the attribute extent is not trusted.`,
    );
    state.identifiersPresent = false;
  } else if (attributeConflicts !== undefined) {
    diagnose(
      state,
      null,
      "attribute-section-overlap",
      `The attribute and ${attributeConflicts.kind} sections overlap, so the attribute extent is not trusted.`,
    );
    state.identifiersPresent = false;
  } else if (features !== undefined && strideFitsEntry) {
    readEvents(read, state, attributeSection, stride, [
      { start: 0n, end: BigInt(headerBytes) },
      attributes,
      data,
      eventTypes,
      ...features,
    ]);
  } else state.identifiersPresent = false;
  return ok({
    recording_id: digest("perf_data", artifact.sha256),
    format: "perf-data",
    artifact,
    file_header: {
      magic: "PERFILE2",
      byte_order: order,
      header_bytes: headerBytes,
      attribute_bytes: rawStride,
      feature_bitmap:
        headerBytes === HEADER_BYTES_WITH_FEATURES ? "present" : "absent",
    },
    attribute_section: attributeSection,
    data_section: data.report,
    events: state.events,
    diagnostics: withIds(
      state.diagnostics,
      artifact.sha256,
      options.maxEvents,
      options.maxIdentifiers,
    ),
    summary: {
      events: state.events.length,
      identifiers: state.identifiers,
      identifiers_present: state.identifiersPresent,
      diagnostics: state.diagnostics.length,
    },
    source_coverage: coverage(!state.incomplete),
    limitations: LIMITATIONS,
  });
};
