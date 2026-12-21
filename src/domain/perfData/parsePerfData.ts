import {
  hasTruncatedPerfDataMagic,
  perfDataByteOrder,
} from "./perfDataFormat.js";
import { readPerfRecords } from "./perfRecords.js";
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

const PERF_DATA_READER_FORMAT = "perf-data";

const HEADER_SIZE_FIELD = 0x08;
const HEADER_BYTES_WITHOUT_FEATURES = 0x48;
const HEADER_BYTES_WITH_FEATURES = 0x68;
const ATTR_SIZE_FIELD = 0x10;
const ATTRS_SECTION_FIELD = 0x18;
const DATA_SECTION_FIELD = 0x28;
const EVENT_TYPES_SECTION_FIELD = 0x38;

const ATTR_TYPE_OFFSET = 0x00;
const ATTR_SIZE_OFFSET = 0x04;
const ATTR_WORD_OFFSETS = {
  config: 0x08,
  sample_period: 0x10,
  sample_type: 0x18,
  read_format: 0x20,
} as const;
const ATTR_FLAGS_OFFSET = 0x28;
const ATTR_SIZE_MIN = 64;
const ATTR_FLAG_FREQ = 0x400n;
const PERF_FILE_SECTION_BYTES = 16;

type Diagnostic = Omit<PerfData["diagnostics"][number], "diagnostic_id">;

interface DecodeState {
  readonly recording: string;
  readonly events: PerfEvent[];
  readonly diagnostics: Diagnostic[];
  readonly maxEvents: number;
  readonly maxIdentifiers: number;
  identifierLimitReported: boolean;
  eventLimitReported: boolean;
  incomplete: boolean;
  identifiers: number;
  identifiersPresent: boolean;
}

const digest = (prefix: string, ...parts: (string | number)[]) =>
  `${prefix}_${sha256Hex(parts.join("\u0000"))}`;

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
  state.diagnostics.push({
    ordinal,
    code,
    message,
    ...(limit === undefined ? {} : { limit }),
  });
};

const safeInteger = (value: bigint): number | null =>
  value > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(value);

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

const UNKNOWN_SECTION: Section = {
  offset: null,
  size: null,
  within_file: false,
};

type Section = PerfData["data_section"];
type InFileSection = Extract<Section, { within_file: true }>;
type ExactSection = Section & { offset: number; size: number };
const exact = (section: Section): section is ExactSection =>
  section.offset !== null && section.size !== null;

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

const headerPrefix = (read: BinaryReader) => {
  const sizePresent = read.bytes.length >= HEADER_SIZE_FIELD + 8;
  const declared = sizePresent ? read.word(HEADER_SIZE_FIELD, 64) : null;
  const end =
    declared === null
      ? 0
      : declared < BigInt(read.bytes.length)
        ? Number(declared)
        : read.bytes.length;
  const word = (field: number) =>
    field + 8 <= end ? safeInteger(read.word(field, 64)) : null;
  const section = (field: number): Section =>
    field + PERF_FILE_SECTION_BYTES <= end
      ? sectionAt(read, field).report
      : { offset: word(field), size: null, within_file: false };
  return {
    sizePresent,
    headerBytes: declared === null ? null : safeInteger(declared),
    stride: word(ATTR_SIZE_FIELD),
    section,
  };
};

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

const readAttributeWords = (
  read: BinaryReader,
  cursor: number,
  state: DecodeState,
  ordinal: number,
) => {
  const unsafe: string[] = [];
  const word = (name: keyof typeof ATTR_WORD_OFFSETS) => {
    const raw = read.word(cursor + ATTR_WORD_OFFSETS[name], 64);
    const value = safeInteger(raw);
    if (value === null) unsafe.push(`${name}=${raw}`);
    return value;
  };
  const values = {
    config: word("config"),
    sample_type: word("sample_type"),
    read_format: word("read_format"),
    sample_period: word("sample_period"),
  };
  if (unsafe.length > 0)
    diagnose(
      state,
      ordinal,
      "unsafe-attribute-value",
      `The following fields at entry ${cursor} exceed Number.MAX_SAFE_INTEGER and are reported as null: ${unsafe.join(", ")}.`,
    );
  return values;
};

const readEvents = (
  read: BinaryReader,
  state: DecodeState,
  section: InFileSection,
  stride: number,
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
      const overlaps = overlapsOwned(idsExtent, ownedSections);
      const invalidExtent = ids.size % 8 !== 0 || !ids.within_file;
      if (overlaps) {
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
      if (ids.size > 0 && (invalidExtent || overlaps))
        state.identifiersPresent = false;
    }
    const flags = read.word(cursor + ATTR_FLAGS_OFFSET, 64);
    state.events.push({
      event_id: digest("perf_event", state.recording, section.offset, cursor),
      ordinal,
      type: read.u32(cursor + ATTR_TYPE_OFFSET),
      ...readAttributeWords(read, cursor, state, ordinal),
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

const coverage = (
  complete: boolean,
  records: PerfData["source_coverage"]["sample_records"] = "not-decoded",
): PerfData["source_coverage"] => ({
  scope: "header-event-attributes-and-record-counts",
  status: complete ? "complete-within-scope" : "partial",
  features: "not-decoded",
  sample_records: records,
  sample_attribution: "not-derived",
  callchains: "not-decoded",
  symbols: "not-resolved",
  build_ids: "not-decoded",
  network: "not-contacted",
});

const LIMITATIONS = [
  "Record counts cover framed records only. Feature payloads and remaining sample fields are not validated.",
  "Sample counts and raw time bounds cannot establish CPU time or execution counts. Loss reports may omit gaps.",
  "Callchains, sampled instruction addresses, module build identities and symbol names are not decoded.",
];

const emptyRecording = (
  artifact: PerfDataArtifact,
  diagnostics: Diagnostic[],
  header: Pick<
    PerfData,
    "file_header" | "attribute_section" | "data_section"
  > = {
    file_header: {
      magic: null,
      byte_order: null,
      header_bytes: null,
      attribute_bytes: null,
      feature_bitmap: null,
    },
    attribute_section: UNKNOWN_SECTION,
    data_section: UNKNOWN_SECTION,
  },
): PerfData => ({
  recording_id: digest("perf_data", artifact.sha256),
  format: "perf-data",
  artifact,
  ...header,
  events: [],
  record_summary: null,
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
    const truncatedMagic = hasTruncatedPerfDataMagic(bytes);
    diagnose(
      state,
      null,
      truncatedMagic ? "truncated-header" : "not-a-perf-data-file",
      truncatedMagic
        ? `The file ends after ${bytes.length} of the 8 magic bytes, so event attributes were not read.`
        : "The file does not start with the PERFILE2 magic in either byte order.",
    );
    return ok(emptyRecording(artifact, state.diagnostics));
  }
  const read = new BinaryReader(bytes, little, PERF_DATA_READER_FORMAT);
  const order = little ? "little-endian" : "big-endian";
  const {
    sizePresent: headerSizePresent,
    headerBytes,
    stride: rawStride,
    section,
  } = headerPrefix(read);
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
        ? `The file ends before the header size field is complete at byte ${HEADER_SIZE_FIELD + 8}.`
        : headerUnrepresentable
          ? "The header size exceeds Number.MAX_SAFE_INTEGER, so event attributes were not read."
          : headerTruncated
            ? `The header declares ${headerBytes} bytes but the file ends at ${bytes.length}, so event attributes were not read.`
            : `The header declares ${headerBytes} bytes; this inventory accepts the ${HEADER_BYTES_WITHOUT_FEATURES}- and ${HEADER_BYTES_WITH_FEATURES}-byte layouts.`,
    );
    return ok(
      emptyRecording(artifact, state.diagnostics, {
        file_header: {
          magic: "PERFILE2",
          byte_order: order,
          header_bytes: headerBytes,
          attribute_bytes: rawStride,
          feature_bitmap: null,
        },
        attribute_section: section(ATTRS_SECTION_FIELD),
        data_section: section(DATA_SECTION_FIELD),
      }),
    );
  }
  const stride = rawStride ?? 0;
  if (rawStride === null)
    diagnose(
      state,
      null,
      "unsafe-attribute-size",
      `The attribute entry stride exceeds Number.MAX_SAFE_INTEGER, so the recorded value cannot be represented and the events were not read.`,
    );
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
  const reserved = [
    { start: 0n, end: BigInt(headerBytes) },
    eventTypes,
    ...(features ?? []),
  ];
  const canCheckData =
    features !== undefined &&
    exact(data.report) &&
    !overlapsOwned(data, [attributes]);
  const dataSection =
    canCheckData && data.report.within_file && !overlapsOwned(data, reserved)
      ? data.report
      : null;
  if (canCheckData && dataSection === null)
    diagnose(
      state,
      null,
      "invalid-data-section",
      "The data section extends beyond the file or overlaps another section. Record counts are unavailable.",
    );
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
      ...reserved,
      attributes,
      data,
    ]);
  } else state.identifiersPresent = false;
  let records: PerfData["record_summary"] = null;
  let recordCoverage: PerfData["source_coverage"]["sample_records"] =
    "not-decoded";
  if (dataSection !== null) {
    const completeEvents =
      attributeSection.within_file &&
      state.events.length * stride === attributeSection.size;
    recordCoverage = "counted";
    records = readPerfRecords(
      read,
      dataSection,
      completeEvents ? state.events : [],
      (code, message) => {
        recordCoverage = "partial";
        diagnose(state, null, code, message);
      },
    );
  }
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
    record_summary: records,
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
    source_coverage: coverage(!state.incomplete, recordCoverage),
    limitations: LIMITATIONS,
  });
};
