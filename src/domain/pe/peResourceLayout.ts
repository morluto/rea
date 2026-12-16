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
} from "./peResourceTreeFacts.js";
import { err, ok, type Result } from "../result.js";
import {
  BinaryFormatFailure,
  BinaryMappingFailure,
  createFileMappingIndex,
} from "../binaryContainer.js";
import { decodeLimit, ParseFailureError } from "../parseFailure.js";
import {
  peDeclaredFileMappings,
  readPeImage,
  readPeImageFromReader,
  type PeImage,
} from "../native/peImage.js";
import type { PeHeaderAnomaly } from "../native/peHeaderAnomalies.js";
import { peImageBaseHex } from "../native/peAddressSpace.js";
import {
  peFailure,
  type PeRangeReader,
  requirePeExtent,
} from "./peImageHeaders.js";

const PE_RESOURCE_DIRECTORY = 2;
const RVA_SPACE = 0x100000000;

export const readPeResourceLayout = (bytes: Buffer) =>
  mapPeResourceLayout(readPeImage(bytes), bytes.length);

export const readPeResourceLayoutAt = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
) =>
  mapPeResourceLayout(
    await readPeImageFromReader({
      size: fileSize,
      prefix,
      readRange: async (offset, length) => {
        const bytes = await read(offset, length);
        if (bytes === undefined || bytes.length !== length)
          return peFailure(`Truncated PE header range at ${String(offset)}.`);
        return bytes;
      },
    }),
    fileSize,
  );

const mapPeResourceLayout = (image: PeImage, fileSize: number) => {
  const index = createFileMappingIndex(
    peDeclaredFileMappings(image),
    image.zero_fills,
  );
  const base = image.image_base;
  const tryMap = (rva: number, size: number): number | undefined => {
    if (rva + size > RVA_SPACE) peFailure("Resource RVA range overflows.");
    const address = base + BigInt(rva);
    let offset: number | undefined;
    try {
      if (size !== 0) offset = index.tryOffset(address, size);
      else {
        offset = index.tryOffset(address, 1);
        if (offset === undefined && rva !== 0) {
          const before = index.tryOffset(address - 1n, 1);
          offset = before === undefined ? undefined : before + 1;
        }
      }
    } catch (cause) {
      if (cause instanceof BinaryMappingFailure)
        return peFailure(
          `Resource range at RVA 0x${rva.toString(16)} (${String(size)} bytes) is ambiguously file-backed.`,
        );
      throw cause;
    }
    if (offset !== undefined) requirePeExtent(fileSize, offset, size);
    return offset;
  };
  const map = (rva: number, size: number): number =>
    tryMap(rva, size) ??
    peFailure(
      `Resource range at RVA 0x${rva.toString(16)} (${String(size)} bytes) is not file-backed.`,
    );
  const resource = image.pe_data_directories[PE_RESOURCE_DIRECTORY];
  const rva = resource?.address ?? 0;
  const declaredSize = resource?.size ?? 0;
  const headerAnomalies: PeHeaderAnomaly[] = [...image.pe_header_anomalies];
  let size = 0;
  if (rva !== 0) {
    const run =
      index.prefix(base + BigInt(rva), RVA_SPACE - rva)?.size ??
      map(rva, PE_RESOURCE_DIRECTORY_BYTES);
    if (declaredSize > run)
      headerAnomalies.push({
        code: "directory_size_past_file_backed_bytes",
        message: `Data directory 2 (resource) declares Size ${String(declaredSize)}, but only ${String(run)} bytes from its RVA are file-backed with one translation; the tree was read within those bytes.`,
      });
    size = run;
  }
  return {
    format: image.bits === 64 ? ("pe32-plus" as const) : ("pe32" as const),
    machine: image.pe_machine,
    imageBase: peImageBaseHex(image.image_base),
    directoryAt:
      resource === undefined
        ? null
        : image.pe_optional_header_file_offset + resource.offset,
    rva,
    size,
    declaredSize,
    headerAnomalies,
    map,
  };
};

export interface PeResourcePayloadRange {
  readonly offset: number;
  readonly bytes: number;
}

type DirectoryFailure = "unreadable" | ParseFailureError<"limit">;

class PeResourceTree {
  #examined = 0;

  constructor(
    readonly layout: ReturnType<typeof readPeResourceLayout>,
    private readonly root: number,
    private readonly read: PeRangeReader,
    private readonly maxEntries: number,
  ) {}

  contains(at: number, length: number): boolean {
    return peResourceRangeFits(at, length, this.layout.size);
  }

  relative(at: number, length: number): Promise<Buffer | undefined> {
    return this.contains(at, length)
      ? this.read(this.root + at, length)
      : Promise.resolve(undefined);
  }

  async directory(at: number): Promise<Result<Buffer, DirectoryFailure>> {
    const header = await this.relative(at, PE_RESOURCE_DIRECTORY_BYTES);
    if (header === undefined) return err("unreadable");
    const { entryCount } = readPeResourceDirectoryFacts(header);
    const rowsAt = at + PE_RESOURCE_DIRECTORY_BYTES;
    const rowsBytes = entryCount * PE_RESOURCE_ENTRY_BYTES;
    if (!this.contains(rowsAt, rowsBytes)) return err("unreadable");
    const required = this.#examined + entryCount;
    if (required > this.maxEntries)
      return err(
        decodeLimit(
          "pe",
          `PE resource directory needs at least ${required} entries; the inspection allowance is ${this.maxEntries}.`,
          { name: PE_RESOURCE_ENTRY_LIMIT, maximum: this.maxEntries, required },
        ),
      );
    this.#examined = required;
    const rows = await this.relative(rowsAt, rowsBytes);
    return rows === undefined ? err("unreadable") : ok(rows);
  }
}

/**
 * How a lookup treats what it could not examine. A `probe` reports no ranges
 * when the tree is unadmitted or never reaches the name; a `complete` lookup
 * is a claim of absence, so an unadmitted tree, an unreadable type branch or
 * an exhausted entry allowance fails even when nothing matched.
 */
export type PeResourceLookup = "probe" | "complete";

const openPeResourceTree = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
  maxEntries: number,
  lookup: PeResourceLookup = "probe",
): Promise<PeResourceTree | undefined> => {
  try {
    const layout = await readPeResourceLayoutAt(prefix, fileSize, read);
    if (layout.size < PE_RESOURCE_DIRECTORY_BYTES) {
      // A zero RVA declares no tree. A declared root too short for its
      // directory header cannot establish that a resource is absent.
      if (lookup === "complete" && layout.rva !== 0)
        return peFailure(
          `PE resource root at RVA 0x${layout.rva.toString(16)} has ${String(layout.size)} file-backed bytes; a resource directory needs ${String(PE_RESOURCE_DIRECTORY_BYTES)}.`,
        );
      return undefined;
    }
    return new PeResourceTree(
      layout,
      layout.map(layout.rva, layout.size),
      read,
      maxEntries,
    );
  } catch (cause) {
    if (
      lookup === "probe" &&
      ((cause instanceof ParseFailureError &&
        (cause.kind === "malformed" || cause.kind === "truncated")) ||
        (cause instanceof BinaryFormatFailure && cause.kind === "unsupported"))
    )
      return undefined;
    throw cause;
  }
};

interface NamedResourceWalk {
  unresolved?: DirectoryFailure;
}

export type PeResourceKey = string | number;

async function* namedResourceTargets(
  tree: PeResourceTree,
  typeId: number,
  name: PeResourceKey,
  walk: NamedResourceWalk,
) {
  const root = await tree.directory(0);
  if (!root.ok) {
    walk.unresolved = root.error;
    return;
  }
  const types = root.value;
  const expected =
    typeof name === "string" ? Buffer.from(name, "utf16le") : undefined;
  for (let at = 0; at < types.length; at += PE_RESOURCE_ENTRY_BYTES) {
    const type = readPeResourceEntryFacts(
      types.subarray(at, at + PE_RESOURCE_ENTRY_BYTES),
    );
    if (type.identity.kind !== "id" || type.identity.id !== typeId) continue;
    const directory =
      type.target.kind === "directory"
        ? await tree.directory(type.target.offset)
        : err("unreadable" as const);
    if (!directory.ok) {
      if (directory.error === "unreadable" || walk.unresolved === undefined)
        walk.unresolved = directory.error;
      continue;
    }
    const names = directory.value;
    for (
      let entry = 0;
      entry < names.length;
      entry += PE_RESOURCE_ENTRY_BYTES
    ) {
      const { identity, target } = readPeResourceEntryFacts(
        names.subarray(entry, entry + PE_RESOURCE_ENTRY_BYTES),
      );
      if (expected === undefined) {
        if (identity.kind === "id" && identity.id === name) yield target;
        continue;
      }
      if (identity.kind !== "name") continue;
      const nameAt = identity.offset;
      const length = await tree.relative(nameAt, PE_RESOURCE_NAME_PREFIX_BYTES);
      if (length === undefined) {
        walk.unresolved = "unreadable";
        continue;
      }
      const { utf16Units, payloadBytes } = readPeResourceNameFacts(length);
      const payloadAt = nameAt + PE_RESOURCE_NAME_PREFIX_BYTES;
      if (!tree.contains(payloadAt, payloadBytes)) {
        walk.unresolved = "unreadable";
        continue;
      }
      if (utf16Units * 2 !== expected.length) continue;
      const candidate = await tree.relative(payloadAt, payloadBytes);
      if (candidate === undefined) walk.unresolved = "unreadable";
      else if (candidate.equals(expected)) yield target;
    }
  }
}

export const hasPeResourceName = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
  typeId: number,
  name: PeResourceKey,
  maxEntries: number,
): Promise<boolean> => {
  const tree = await openPeResourceTree(prefix, fileSize, read, maxEntries);
  if (tree === undefined) return false;
  const first = await namedResourceTargets(tree, typeId, name, {}).next();
  return first.done !== true;
};

export const locatePeResourcePayloads = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
  typeId: number,
  name: PeResourceKey,
  maxEntries: number,
  lookup: PeResourceLookup = "probe",
): Promise<readonly PeResourcePayloadRange[]> => {
  const tree = await openPeResourceTree(
    prefix,
    fileSize,
    read,
    maxEntries,
    lookup,
  );
  if (tree === undefined) return [];
  const label = typeof name === "string" ? name : `#${String(name)}`;
  const found: PeResourcePayloadRange[] = [];
  const walk: NamedResourceWalk = {};
  for await (const target of namedResourceTargets(tree, typeId, name, walk)) {
    if (target.kind !== "directory")
      return peFailure(`PE ${label} resource directory is unreadable.`);
    const directory = await tree.directory(target.offset);
    if (!directory.ok) {
      if (directory.error === "unreadable")
        return peFailure(`PE ${label} resource directory is unreadable.`);
      throw directory.error;
    }
    const languages = directory.value;
    const before = found.length;
    for (let at = 0; at < languages.length; at += PE_RESOURCE_ENTRY_BYTES) {
      const language = readPeResourceEntryFacts(
        languages.subarray(at, at + PE_RESOURCE_ENTRY_BYTES),
      );
      if (language.target.kind !== "data")
        return peFailure(`PE ${label} resource language entry is a directory.`);
      const data = await tree.relative(
        language.target.offset,
        PE_RESOURCE_DATA_ENTRY_BYTES,
      );
      if (data === undefined)
        return peFailure(`PE ${label} resource data entry is truncated.`);
      const { rva, size } = readPeResourceDataEntryFacts(data);
      found.push({ offset: tree.layout.map(rva, size), bytes: size });
    }
    if (found.length === before)
      return peFailure(`PE ${label} resource has no data entry.`);
  }
  if (
    walk.unresolved !== undefined &&
    (found.length > 0 || lookup === "complete")
  ) {
    if (walk.unresolved === "unreadable")
      return peFailure(
        found.length > 0
          ? `PE ${label} resource sits beside a resource type branch that cannot be read.`
          : `PE resource tree cannot be read completely to rule out the ${label} resource.`,
      );
    throw walk.unresolved;
  }
  return found;
};
