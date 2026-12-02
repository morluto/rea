import {
  PE_RESOURCE_DATA_ENTRY_BYTES,
  PE_RESOURCE_DIRECTORY_BYTES,
  PE_RESOURCE_ENTRY_BYTES,
  PE_RESOURCE_ENTRY_LIMIT,
  PE_RESOURCE_NAME_PREFIX_BYTES,
  peResourceRangeFits,
  readPeResourceDataEntryFacts,
  readPeResourceDirectoryFacts,
  readPeResourceEntryFacts,
  readPeResourceNameFacts,
  type PeResourceIdentityDeclaration,
} from "./peResourceTreeFacts.js";
import { createHash } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import type { ArtifactLimitBoundary } from "../artifactOperationError.js";
import { BinaryReader } from "../binaryContainer.js";
import { jsonParts } from "../jsonSerialization.js";
import {
  PE_RESOURCE_METADATA_BUDGET,
  type InspectPeResourcesInput,
  type PeResourceIdentity,
  type PeResources,
} from "../native/peResources.js";
import { decodeLimit, type LimitRef } from "../parseFailure.js";
import { peFailure, requirePeExtent } from "./peImageHeaders.js";
import { peDirectorySizeAnomaly } from "../native/peHeaderAnomalies.js";
import { readPeResourceLayoutAt } from "./peResourceLayout.js";
import type { PrefixedByteSource } from "../byteSource.js";
import { bufferByteSource } from "../byteSource.js";
import {
  BYTE_PRESERVING_CODE_PAGE,
  MAX_DELPHI_FORM_RETAINED_BYTES,
  MAX_DELPHI_FORM_SIGNATURE_PREFIX_BYTES,
  RESOURCE_CODE_PAGES,
  type DelphiFormCollectionItem,
  type DelphiFormListEntry,
  type DelphiFormObject,
  type DelphiFormPosition,
  type DelphiFormProperty,
  type DelphiFormRange,
  type DelphiFormResource,
  type DelphiFormText,
  type DelphiFormValue,
} from "../native/delphiForm.js";
import {
  DELPHI_FORM_LIMITATIONS,
  decodeDelphiFormStream,
  detectDelphiFormSignature,
} from "./DelphiFormStream.js";

type PeResourceLayout = Awaited<ReturnType<typeof readPeResourceLayoutAt>>;
type PeResourceInventory = Omit<PeResources, "artifact">;

/** Payload projections that a caller reading only the inventory does not need. */
export interface PeResourceProjectionOptions {
  /**
   * Decode RT_GROUP_ICON and Delphi/C++Builder form payloads. Carrier probes
   * that read only the inventory turn this off so an unrelated malformed or
   * oversized payload cannot abort their layout decision.
   */
  readonly decodePayloads?: boolean;
}

type Range = { offset: number; bytes: number };
type OccupiedRange = Range & {
  kind: "directory" | "name" | "data-entry" | "payload";
};
/** Limit name of the retained resource metadata budget (`max_metadata_bytes`). */
const METADATA_LIMIT = "pe_resource_metadata_bytes";
const limit = (message: string, name: string, maximum: number): never => {
  throw decodeLimit("pe", message, { name, maximum });
};

/** The bound a PE resource decode limit constrains: retained metadata or directory entries. */
export const peResourceLimitBoundary = (
  limit: LimitRef,
): ArtifactLimitBoundary | undefined =>
  limit.name === METADATA_LIMIT
    ? "memory"
    : limit.name === PE_RESOURCE_ENTRY_LIMIT
      ? "capacity"
      : undefined;
/** Count bytes through the canonical bounded JSON writer. */
const jsonBytes = (value: unknown, maximum: number): number => {
  let size = 0;
  for (const part of jsonParts(value)) {
    size += Buffer.byteLength(part, "utf8");
    if (size > maximum) return size;
  }
  return size;
};
const identityKey = (id: PeResourceIdentity): string =>
  id.kind === "id" ? `id:${String(id.id)}` : `name:${id.utf16le_hex}`;

/**
 * Decode PE resources from a verified random-access source without buffering
 * the full PE image in memory.
 */
export const parsePeResourcesFromSource = async (
  source: PrefixedByteSource,
  artifact: PeResources["artifact"],
  input: InspectPeResourcesInput,
  signal?: AbortSignal,
  options: PeResourceProjectionOptions = {},
): Promise<PeResources> => {
  signal?.throwIfAborted();
  const { decodePayloads = true } = options;
  const layout = await readPeResourceLayoutAt(
    source.prefix,
    source.size,
    (offset, length) => source.readRange(offset, length),
  );
  return boundedResourceResult(
    {
      artifact,
      ...(await parsePeResourceInventory(
        source,
        input.max_entries,
        signal,
        layout,
        input.max_metadata_bytes,
        decodePayloads,
      )),
    },
    signal,
    input.max_metadata_bytes,
  );
};

/** Decode entries from an admitted layout without requiring a carrier identity. */
export const readPeResourceEntries = async (
  bytes: Buffer,
  layout: PeResourceLayout,
  maxEntries: number,
  signal: AbortSignal | undefined,
  options: PeResourceProjectionOptions = {},
): Promise<PeResources["resources"]> =>
  boundedResourceResult(
    await parsePeResourceInventory(
      bufferByteSource(bytes),
      maxEntries,
      signal,
      layout,
      PE_RESOURCE_METADATA_BUDGET.default_value,
      options.decodePayloads ?? false,
    ),
    signal,
    PE_RESOURCE_METADATA_BUDGET.default_value,
  ).resources;

/**
 * Decode the conventional type/name/language tree; never infer payload
 * meaning or runtime loading. Malformed structure and exhausted budgets are
 * `ParseFailureError`s (`peResourceLimitBoundary` names a limit's bound); a
 * caller's cancellation rethrows `signal.reason`.
 */
const parsePeResourceInventory = async (
  source: PrefixedByteSource,
  maxEntries: number,
  signal: AbortSignal | undefined,
  layout: PeResourceLayout,
  metadataBudget: number,
  decodePayloads: boolean,
): Promise<PeResourceInventory> => {
  signal?.throwIfAborted();
  const readBytes = (offset: number, length: number): Promise<Buffer> =>
    length === 0
      ? Promise.resolve(Buffer.alloc(0))
      : source.readRange(offset, length);
  const directories: PeResources["directories"] = [];
  const resources: PeResources["resources"] = [];
  const occupied: OccupiedRange[] = [];
  const names = new Map<number, PeResourceIdentity>();
  let examined = 0;
  let metadataBytes = 0;
  const ensureCapacity = (projectedBytes: number): void => {
    if (metadataBytes + projectedBytes > metadataBudget)
      limit(
        `PE resource metadata exceeds max_metadata_bytes (${String(metadataBudget)}).`,
        METADATA_LIMIT,
        metadataBudget,
      );
  };
  const accountBytes = (projectedBytes: number): void => {
    ensureCapacity(projectedBytes);
    metadataBytes += projectedBytes;
  };
  const account = (value: unknown): void => {
    // Rows are retained in arrays; reserve a separator along with each row.
    accountBytes(jsonBytes(value, metadataBudget - metadataBytes - 1) + 1);
  };
  const reserveDecodedName = (utf16Units: number): void => {
    // A JSON string can need six ASCII bytes per UTF-16 code unit (for example,
    // a control character encoded as `\\u0000`). The original spelling and
    // its hex form are both retained in the result.
    const projectedBytes = 10 * utf16Units + 256;
    ensureCapacity(projectedBytes);
  };
  const root = layout.size === 0 ? 0 : layout.map(layout.rva, layout.size);
  // Farthest tree byte read, relative to the root, to compare with Size.
  let walked = 0;
  const relative = (at: number, length: number): number => {
    if (!peResourceRangeFits(at, length, layout.size))
      peFailure(
        "Resource directory offset leaves the file-backed resource interval.",
      );
    requirePeExtent(source.size, root + at, length);
    walked = Math.max(walked, at + length);
    return root + at;
  };
  const recordRange = (
    offset: number,
    size: number,
    kind: OccupiedRange["kind"],
  ): Range => {
    const range = { offset, bytes: size };
    if (size > 0) occupied.push({ ...range, kind });
    return range;
  };
  const readIdentity = async (
    declaration: PeResourceIdentityDeclaration,
  ): Promise<PeResourceIdentity> => {
    if (declaration.kind === "id") return { kind: "id", id: declaration.id };
    const at = declaration.offset;
    const previous = names.get(at);
    if (previous !== undefined) return previous;
    if (at % 2 !== 0) peFailure("Unaligned PE resource name.");
    const start = relative(at, PE_RESOURCE_NAME_PREFIX_BYTES);
    const { utf16Units, payloadBytes: length } = readPeResourceNameFacts(
      await readBytes(start, PE_RESOURCE_NAME_PREFIX_BYTES),
    );
    relative(at, PE_RESOURCE_NAME_PREFIX_BYTES + length);
    reserveDecodedName(utf16Units);
    const raw = await readBytes(start + PE_RESOURCE_NAME_PREFIX_BYTES, length);
    const value: PeResourceIdentity = {
      kind: "name",
      name: raw.toString("utf16le"),
      utf16le_hex: raw.toString("hex"),
      location: recordRange(
        start,
        PE_RESOURCE_NAME_PREFIX_BYTES + length,
        "name",
      ),
    };
    names.set(at, value);
    return value;
  };
  const visit = async (
    at: number,
    path: PeResourceIdentity[],
    entryLocations: Range[],
    ancestors: ReadonlySet<number>,
  ): Promise<void> => {
    if (ancestors.has(at)) peFailure("Cyclic PE resource directory.");
    const header = relative(at, PE_RESOURCE_DIRECTORY_BYTES);
    const facts = readPeResourceDirectoryFacts(
      await readBytes(header, PE_RESOURCE_DIRECTORY_BYTES),
    );
    const { namedEntries: named, idEntries: ids, entryCount: count } = facts;
    const entriesBytes = PE_RESOURCE_ENTRY_BYTES * count;
    relative(at, PE_RESOURCE_DIRECTORY_BYTES + entriesBytes);
    if (count > maxEntries - examined)
      limit(
        "PE resource directory entry budget exceeded; no partial inventory was returned.",
        PE_RESOURCE_ENTRY_LIMIT,
        maxEntries,
      );
    examined += count;
    const directory = {
      path,
      entry_locations: entryLocations,
      location: recordRange(
        header,
        PE_RESOURCE_DIRECTORY_BYTES + entriesBytes,
        "directory",
      ),
      characteristics: facts.characteristics,
      timestamp: facts.timestamp,
      major_version: facts.majorVersion,
      minor_version: facts.minorVersion,
      named_entries: named,
      id_entries: ids,
    };
    account(directory);
    directories.push(directory);
    const entryTable = await readBytes(
      header + PE_RESOURCE_DIRECTORY_BYTES,
      entriesBytes,
    );
    const keys = new Set<string>();
    let previousId = -1;
    const nested = new Set([...ancestors, at]);
    for (let index = 0; index < count; index++) {
      if (index % 128 === 0) {
        await setImmediate();
        signal?.throwIfAborted();
      }
      const entryOffset = index * PE_RESOURCE_ENTRY_BYTES;
      const entry = header + PE_RESOURCE_DIRECTORY_BYTES + entryOffset;
      const record = readPeResourceEntryFacts(
        entryTable.subarray(entryOffset, entryOffset + PE_RESOURCE_ENTRY_BYTES),
      );
      if ((record.identity.kind === "name") !== index < named)
        peFailure(
          "Resource name/ID entry counts disagree with encoded identities.",
        );
      const identity = await readIdentity(record.identity);
      const key = identityKey(identity);
      if (keys.has(key))
        peFailure("Duplicate identity within a resource directory.");
      keys.add(key);
      if (identity.kind === "id") {
        if (identity.id < previousId)
          peFailure("PE resource directory numeric IDs are out of order.");
        previousId = identity.id;
      }
      const next = [...path, identity];
      const locations = [
        ...entryLocations,
        { offset: entry, bytes: PE_RESOURCE_ENTRY_BYTES },
      ];
      const { offset } = record.target;
      if (record.target.kind === "directory") {
        if (next.length >= 3)
          peFailure(
            "Unsupported resource tree deeper than type/name/language.",
          );
        await visit(offset, next, locations, nested);
      } else {
        if (next.length !== 3)
          peFailure(
            "Unsupported resource leaf outside the type/name/language profile.",
          );
        const data = relative(offset, PE_RESOURCE_DATA_ENTRY_BYTES);
        const { rva, size, codePage, reserved } = readPeResourceDataEntryFacts(
          await readBytes(data, PE_RESOURCE_DATA_ENTRY_BYTES),
        );
        const payloadOffset = layout.map(rva, size);
        const [type, name, language] = next;
        if (type === undefined || name === undefined || language === undefined)
          return peFailure("Incomplete resource identity.");
        const resource = {
          index: resources.length,
          type,
          name,
          language,
          entry_locations: locations,
          data_entry_location: recordRange(
            data,
            PE_RESOURCE_DATA_ENTRY_BYTES,
            "data-entry",
          ),
          code_page: codePage,
          reserved,
          payload: {
            rva,
            location: recordRange(payloadOffset, size, "payload"),
            sha256: "0".repeat(64),
          },
        };
        account(resource);
        resources.push(resource);
      }
    }
  };
  if (layout.size > 0) await visit(0, [], [], new Set());
  rejectOverlappingRanges(occupied);
  const hashes = new Map<string, string>();
  for (const resource of resources) {
    const range = resource.payload.location;
    const key = `${String(range.offset)}:${String(range.bytes)}`;
    let digest = hashes.get(key);
    if (digest === undefined) {
      const hash = createHash("sha256");
      for (let offset = 0; offset < range.bytes; offset += 1048576) {
        await setImmediate();
        signal?.throwIfAborted();
        hash.update(
          await readBytes(
            range.offset + offset,
            Math.min(1048576, range.bytes - offset),
          ),
        );
      }
      digest = hash.digest("hex");
      hashes.set(key, digest);
    }
    resource.payload.sha256 = digest;
  }
  const delphiForms = decodePayloads
    ? await readDelphiForms(
        readBytes,
        resources,
        account,
        ensureCapacity,
        () => metadataBudget - metadataBytes,
      )
    : [];
  const iconGroups = decodePayloads
    ? await readIconGroups(readBytes, resources, account, ensureCapacity)
    : [];
  return {
    format: layout.format,
    machine: layout.machine,
    image_base: layout.imageBase,
    directory:
      layout.size === 0 || layout.directoryAt === null
        ? null
        : {
            rva: layout.rva,
            location: {
              offset: root,
              bytes: Math.max(
                walked,
                Math.min(layout.declaredSize, layout.size),
              ),
            },
            data_directory_location: { offset: layout.directoryAt, bytes: 8 },
          },
    directories,
    resources,
    icon_groups: iconGroups,
    delphi_forms: delphiForms,
    coverage: {
      status: "complete",
      examined_entries: examined,
      resources: resources.length,
    },
    header_anomalies:
      walked > layout.declaredSize
        ? [
            ...layout.headerAnomalies,
            peDirectorySizeAnomaly("resource", 2, layout.declaredSize, walked),
          ]
        : [...layout.headerAnomalies],
    limitations: decodePayloads
      ? [
          "Static PE32/PE32+ type/name/language resource inventory; payloads other than RT_GROUP_ICON and Delphi/C++Builder forms (TPF0/TPF1 RT_RCDATA) remain opaque.",
          ...DELPHI_FORM_LIMITATIONS,
          "Icon candidates are resource-table relationships. Language fallback, image decoding and actual shell/window loading are not observed.",
          "Exact shared byte ranges are retained; non-identical overlapping resource structures or payloads are rejected.",
        ]
      : [
          "Inventory-only parse for carrier probes; RT_GROUP_ICON and Delphi/C++Builder form payload projections were not decoded.",
          "Exact shared byte ranges are retained; non-identical overlapping resource structures or payloads are rejected.",
        ],
  };
};

const boundedResourceResult = <Report extends PeResourceInventory>(
  report: Report,
  signal: AbortSignal | undefined,
  metadataBudget: number,
): Report => {
  signal?.throwIfAborted();
  if (jsonBytes(report, metadataBudget) > metadataBudget)
    limit(
      `PE resource result exceeds max_metadata_bytes (${String(metadataBudget)}).`,
      METADATA_LIMIT,
      metadataBudget,
    );
  return report;
};

const rejectOverlappingRanges = (ranges: OccupiedRange[]): void => {
  ranges.sort(
    (left, right) => left.offset - right.offset || right.bytes - left.bytes,
  );
  let previous: OccupiedRange | undefined;
  for (const current of ranges) {
    if (
      previous !== undefined &&
      current.offset < previous.offset + previous.bytes &&
      (current.offset !== previous.offset ||
        current.bytes !== previous.bytes ||
        current.kind !== previous.kind)
    )
      peFailure("Non-identical resource byte ranges overlap.");
    previous = current;
  }
};

const readIconGroups = async (
  readBytes: (offset: number, length: number) => Promise<Buffer>,
  resources: PeResources["resources"],
  account: (value: unknown) => void,
  ensureCapacity: (projectedBytes: number) => void,
): Promise<PeResources["icon_groups"]> => {
  const imagesById = new Map<number, PeResources["resources"]>();
  for (const resource of resources) {
    if (
      resource.type.kind !== "id" ||
      resource.type.id !== 3 ||
      resource.name.kind !== "id"
    )
      continue;
    const candidates = imagesById.get(resource.name.id) ?? [];
    candidates.push(resource);
    imagesById.set(resource.name.id, candidates);
  }
  const groups: PeResources["icon_groups"] = [];
  for (const group of resources) {
    if (group.type.kind !== "id" || group.type.id !== 14) continue;
    const { offset, bytes: size } = group.payload.location;
    const headerBytes = 6;
    const entryBytes = 14;
    if (size < headerBytes) peFailure("Malformed RT_GROUP_ICON header.");
    const header = new BinaryReader(
      await readBytes(offset, headerBytes),
      true,
      "pe",
    );
    if (header.u16(0) !== 0 || header.u16(2) !== 1)
      peFailure("Malformed RT_GROUP_ICON header.");
    const count = header.u16(4);
    const entriesBytes = count * entryBytes;
    if (size !== headerBytes + entriesBytes)
      peFailure("RT_GROUP_ICON length does not match its image count.");
    const entriesOffset = offset + headerBytes;
    const reader = new BinaryReader(
      await readBytes(entriesOffset, entriesBytes),
      true,
      "pe",
    );
    const images: PeResources["icon_groups"][number]["images"] = [];
    for (let index = 0; index < count; index++) {
      const at = index * entryBytes;
      const id = reader.u16(at + 12);
      const candidates = imagesById.get(id) ?? [];
      const exact = candidates.find(
        (resource) =>
          identityKey(resource.language) === identityKey(group.language),
      );
      // Indices are uint32 values and each needs at most ten decimal digits
      // plus a comma. Check the expanded candidate list before allocating it.
      ensureCapacity(302 + candidates.length * 11);
      const declaredBytes = reader.u32(at + 8);
      const image = {
        location: { offset: entriesOffset + at, bytes: entryBytes },
        width: reader.u8(at),
        height: reader.u8(at + 1),
        color_count: reader.u8(at + 2),
        reserved: reader.u8(at + 3),
        planes: reader.u16(at + 4),
        bit_count: reader.u16(at + 6),
        declared_bytes: declaredBytes,
        resource_id: id,
        candidate_resource_indices: candidates.map(({ index }) => index),
        same_language_resource_index: exact?.index ?? null,
        size_matches:
          exact === undefined
            ? null
            : exact.payload.location.bytes === declaredBytes,
      };
      account(image);
      images.push(image);
    }
    account({ resource_index: group.index, images: [] });
    groups.push({ resource_index: group.index, images });
  }
  return groups;
};

const shiftRange = (range: DelphiFormRange, base: number): DelphiFormRange => ({
  offset: range.offset + base,
  bytes: range.bytes,
});

const shiftText = (text: DelphiFormText, base: number): DelphiFormText => ({
  ...text,
  location: shiftRange(text.location, base),
});

const shiftPosition = (
  position: DelphiFormPosition,
  base: number,
): DelphiFormPosition => ({
  ...position,
  location: shiftRange(position.location, base),
});

const shiftProperty = (
  property: DelphiFormProperty,
  base: number,
): DelphiFormProperty => ({
  ...property,
  name: shiftText(property.name, base),
  value: shiftValue(property.value, base),
  location: shiftRange(property.location, base),
});

const shiftValue = (value: DelphiFormValue, base: number): DelphiFormValue => {
  const location = shiftRange(value.location, base);
  switch (value.kind) {
    case "null":
    case "nil":
    case "boolean":
    case "integer":
    case "float":
    case "identifier":
    case "binary":
    case "unknown":
      return { ...value, location };
    case "string":
      return { ...value, location };
    case "list":
      return {
        ...value,
        items: value.items.map((item): DelphiFormListEntry => ({
          ...item,
          marker_location: shiftRange(item.marker_location, base),
          value: shiftValue(item.value, base),
        })),
        location,
      };
    case "set":
      return {
        ...value,
        names: value.names.map((name) => shiftText(name, base)),
        location,
      };
    case "collection":
      return {
        ...value,
        items: value.items.map((item): DelphiFormCollectionItem => ({
          ...item,
          position:
            item.position === null ? null : shiftPosition(item.position, base),
          properties: item.properties.map((property) =>
            shiftProperty(property, base),
          ),
          location: shiftRange(item.location, base),
        })),
        location,
      };
  }
};

const shiftObject = (
  object: DelphiFormObject,
  base: number,
): DelphiFormObject => ({
  ...object,
  location: shiftRange(object.location, base),
  child_position:
    object.child_position === null
      ? null
      : shiftPosition(object.child_position, base),
  class_name:
    object.class_name === null ? null : shiftText(object.class_name, base),
  component_name:
    object.component_name === null
      ? null
      : shiftText(object.component_name, base),
  properties: object.properties.map((property) =>
    shiftProperty(property, base),
  ),
  children: object.children.map((child) => shiftObject(child, base)),
  unknown:
    object.unknown === null
      ? null
      : {
          ...object.unknown,
          location: shiftRange(object.unknown.location, base),
        },
});

/**
 * Decode Delphi/C++Builder binary forms in RT_RCDATA payloads the way
 * `readIconGroups` decodes RT_GROUP_ICON. Offsets are shifted from the payload
 * back to absolute file offsets so every projection stays traceable to the
 * resource it came from. Payloads without a filer signature stay opaque.
 */
const readDelphiForms = async (
  readBytes: (offset: number, length: number) => Promise<Buffer>,
  resources: PeResources["resources"],
  account: (value: unknown) => void,
  ensureCapacity: (projectedBytes: number) => void,
  remainingCapacity: () => number,
): Promise<DelphiFormResource[]> => {
  const forms: DelphiFormResource[] = [];
  for (const resource of resources) {
    if (resource.type.kind !== "id" || resource.type.id !== 10) continue;
    const { offset, bytes: size } = resource.payload.location;
    if (size < 4) continue;
    const probe = await readBytes(
      offset,
      Math.min(size, MAX_DELPHI_FORM_SIGNATURE_PREFIX_BYTES + 4),
    );
    if (detectDelphiFormSignature(probe, 0, probe.length) === null) continue;
    // Reserve the envelope before reading a projected payload; the decoder
    // gets the rest of the remaining metadata allowance for retained text.
    ensureCapacity(1024);
    const payload = await readBytes(
      offset,
      Math.min(size, MAX_DELPHI_FORM_RETAINED_BYTES),
    );
    const declaredPage = RESOURCE_CODE_PAGES[resource.code_page];
    const declared =
      resource.code_page === 0
        ? undefined
        : (declaredPage ?? BYTE_PRESERVING_CODE_PAGE);
    const allowance = Math.max(0, remainingCapacity() - 1024);
    const decoded = decodeDelphiFormStream(payload, 0, payload.length, {
      ...(declared === undefined ? {} : { code_page: declared }),
      max_text_bytes: allowance,
      max_bytes: allowance,
    });
    if (decoded === null) continue;
    const prefix = decoded.signature.prefix;
    const form: DelphiFormResource = {
      resource_index: resource.index,
      signature: decoded.signature.signature,
      version: decoded.signature.version,
      signature_location: shiftRange(decoded.signature.location, offset),
      prefix:
        prefix === null
          ? null
          : { ...prefix, location: shiftRange(prefix.location, offset) },
      declared_code_page: resource.code_page,
      code_page: decoded.code_page,
      code_page_source:
        resource.code_page === 0
          ? "default"
          : declaredPage === undefined
            ? "unsupported"
            : "resource",
      root: shiftObject(decoded.root, offset),
    };
    account(form);
    forms.push(form);
  }
  return forms;
};
