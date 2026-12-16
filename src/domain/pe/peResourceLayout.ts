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

const openPeResourceTree = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
  maxEntries: number,
): Promise<PeResourceTree | undefined> => {
  try {
    const layout = await readPeResourceLayoutAt(prefix, fileSize, read);
    if (layout.size < PE_RESOURCE_DIRECTORY_BYTES) return undefined;
    return new PeResourceTree(
      layout,
      layout.map(layout.rva, layout.size),
      read,
      maxEntries,
    );
  } catch (cause) {
    if (
      (cause instanceof ParseFailureError &&
        (cause.kind === "malformed" || cause.kind === "truncated")) ||
      (cause instanceof BinaryFormatFailure && cause.kind === "unsupported")
    )
      return undefined;
    throw cause;
  }
};

const readResourceName = async (
  tree: PeResourceTree,
  nameAt: number,
  expectedUnits?: number,
): Promise<Buffer | "unreadable" | undefined> => {
  const length = await tree.relative(nameAt, PE_RESOURCE_NAME_PREFIX_BYTES);
  if (length === undefined) return "unreadable";
  const { utf16Units, payloadBytes } = readPeResourceNameFacts(length);
  const payloadAt = nameAt + PE_RESOURCE_NAME_PREFIX_BYTES;
  if (!tree.contains(payloadAt, payloadBytes)) return "unreadable";
  if (expectedUnits !== undefined && utf16Units !== expectedUnits)
    return undefined;
  return (await tree.relative(payloadAt, payloadBytes)) ?? "unreadable";
};

interface NamedResourceWalk {
  unresolved?: DirectoryFailure;
}

async function* namedResourceTargets(
  tree: PeResourceTree,
  typeId: number,
  name: string,
  walk: NamedResourceWalk,
) {
  const root = await tree.directory(0);
  if (!root.ok) return;
  const types = root.value;
  const expected = Buffer.from(name, "utf16le");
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
      if (identity.kind !== "name") continue;
      const candidate = await readResourceName(
        tree,
        identity.offset,
        name.length,
      );
      if (candidate === "unreadable") walk.unresolved = "unreadable";
      else if (candidate?.equals(expected) === true) yield target;
    }
  }
}

export const hasPeResourceName = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
  typeId: number,
  name: string,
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
  name: string,
  maxEntries: number,
): Promise<readonly PeResourcePayloadRange[]> => {
  const tree = await openPeResourceTree(prefix, fileSize, read, maxEntries);
  if (tree === undefined) return [];
  const found: PeResourcePayloadRange[] = [];
  const walk: NamedResourceWalk = {};
  for await (const target of namedResourceTargets(tree, typeId, name, walk)) {
    if (target.kind !== "directory")
      return peFailure(`PE ${name} resource directory is unreadable.`);
    const directory = await tree.directory(target.offset);
    if (!directory.ok) {
      if (directory.error === "unreadable")
        return peFailure(`PE ${name} resource directory is unreadable.`);
      throw directory.error;
    }
    const languages = directory.value;
    const before = found.length;
    for (let at = 0; at < languages.length; at += PE_RESOURCE_ENTRY_BYTES) {
      const language = readPeResourceEntryFacts(
        languages.subarray(at, at + PE_RESOURCE_ENTRY_BYTES),
      );
      if (language.target.kind !== "data")
        return peFailure(`PE ${name} resource language entry is a directory.`);
      const data = await tree.relative(
        language.target.offset,
        PE_RESOURCE_DATA_ENTRY_BYTES,
      );
      if (data === undefined)
        return peFailure(`PE ${name} resource data entry is truncated.`);
      const { rva, size } = readPeResourceDataEntryFacts(data);
      found.push({ offset: tree.layout.map(rva, size), bytes: size });
    }
    if (found.length === before)
      return peFailure(`PE ${name} resource has no data entry.`);
  }
  if (walk.unresolved !== undefined && found.length > 0) {
    if (walk.unresolved === "unreadable")
      return peFailure(
        `PE ${name} resource sits beside a resource type branch that cannot be read.`,
      );
    throw walk.unresolved;
  }
  return found;
};

/** A resource directory entry's identity: an integer ID or a UTF-16 name. */
export type PeResourceEntryKey =
  | { readonly kind: "id"; readonly id: number }
  | { readonly kind: "name"; readonly name: string };

/** One `typeId` resource and the payload of each of its languages. */
export interface PeResourceTypeEntry {
  readonly key: PeResourceEntryKey;
  readonly payloads: readonly (PeResourcePayloadRange & {
    readonly language: PeResourceEntryKey;
  })[];
}

/**
 * Every resource under the `typeId` type directories, for readers that do
 * not know the names in advance. Unlike the name probes this is a claim of
 * completeness: an image without a resource directory has no entries, but a
 * declared tree that cannot be read completely, an exhausted entry allowance
 * or an unmapped payload fails rather than reporting fewer entries.
 */
export const listPeResourceTypeEntries = async (
  prefix: Buffer,
  fileSize: number,
  read: PeRangeReader,
  typeId: number,
  maxEntries: number,
): Promise<readonly PeResourceTypeEntry[]> => {
  const layout = await readPeResourceLayoutAt(prefix, fileSize, read);
  if (layout.rva === 0) return [];
  if (layout.size < PE_RESOURCE_DIRECTORY_BYTES)
    return peFailure(
      `PE resource root at RVA 0x${layout.rva.toString(16)} has ${String(layout.size)} file-backed bytes; a resource directory needs ${String(PE_RESOURCE_DIRECTORY_BYTES)}.`,
    );
  const tree = new PeResourceTree(
    layout,
    layout.map(layout.rva, layout.size),
    read,
    maxEntries,
  );
  const directory = async (at: number): Promise<Buffer> => {
    const rows = await tree.directory(at);
    if (rows.ok) return rows.value;
    if (rows.error === "unreadable")
      return peFailure(
        `PE resource directory at +${String(at)} is unreadable.`,
      );
    throw rows.error;
  };
  const key = async (
    identity: PeResourceIdentityDeclaration,
  ): Promise<PeResourceEntryKey> => {
    if (identity.kind === "id") return identity;
    const name = await readResourceName(tree, identity.offset);
    if (name === "unreadable" || name === undefined)
      return peFailure(
        `PE resource name at +${String(identity.offset)} is unreadable.`,
      );
    return { kind: "name", name: name.toString("utf16le") };
  };
  const rows = (bytes: Buffer) =>
    Array.from({ length: bytes.length / PE_RESOURCE_ENTRY_BYTES }, (_, index) =>
      readPeResourceEntryFacts(
        bytes.subarray(
          index * PE_RESOURCE_ENTRY_BYTES,
          (index + 1) * PE_RESOURCE_ENTRY_BYTES,
        ),
      ),
    );
  const entries: PeResourceTypeEntry[] = [];
  for (const type of rows(await directory(0))) {
    if (type.identity.kind !== "id" || type.identity.id !== typeId) continue;
    if (type.target.kind !== "directory")
      return peFailure(
        `PE resource type ${String(typeId)} is not a directory.`,
      );
    for (const entry of rows(await directory(type.target.offset))) {
      const entryKey = await key(entry.identity);
      if (entry.target.kind !== "directory")
        return peFailure(
          `PE resource type ${String(typeId)} entry is not a language directory.`,
        );
      const payloads: (PeResourcePayloadRange & {
        language: PeResourceEntryKey;
      })[] = [];
      for (const language of rows(await directory(entry.target.offset))) {
        if (language.target.kind !== "data")
          return peFailure(
            `PE resource type ${String(typeId)} language entry is a directory.`,
          );
        const data = await tree.relative(
          language.target.offset,
          PE_RESOURCE_DATA_ENTRY_BYTES,
        );
        if (data === undefined)
          return peFailure(
            `PE resource type ${String(typeId)} data entry is truncated.`,
          );
        const { rva, size } = readPeResourceDataEntryFacts(data);
        payloads.push({
          language: await key(language.identity),
          offset: layout.map(rva, size),
          bytes: size,
        });
      }
      entries.push({ key: entryKey, payloads });
    }
  }
  return entries;
};
