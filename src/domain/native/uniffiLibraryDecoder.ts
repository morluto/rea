import {
  BinaryFormatFailure,
  BinaryMappingFailure,
  BinaryReader,
  createFileMappingIndex,
  DEFAULT_NATIVE_STRUCTURE_BYTES,
  hasElfMagic,
  imageFileMappings,
} from "../binaryContainer.js";
import { readElfImage } from "./elfImage.js";
import { parseNativeExports } from "./nativeExportParser.js";
import { readBinaryContainer } from "./readBinaryContainer.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { boundedList } from "../boundedList.js";
import { decodeLimit } from "../parseFailure.js";
import { decodeUtf8PreservingBomOrNull } from "../strictUtf8.js";
import {
  UNIFFI_LIBRARY_FORMAT,
  type UniffiLibrary,
  type UniffiLibraryLimits,
  type UniffiNamespace,
} from "./uniffiLibrary.js";

/** One named export and the virtual address it resolves to, if any. */
export interface UniffiExport {
  readonly name: string;
  readonly address: bigint | null;
}

/** Read `length` bytes at a virtual address, or fewer at the end of its mapping; null when unmapped. */
export type UniffiByteRead = (address: bigint, length: number) => Buffer | null;

/** Metadata buffer kind codes this reader decodes (uniffi_meta). */
const METADATA_FIELDS: Readonly<
  Record<number, { kind: "namespace" | "udl_file"; fields: readonly string[] }>
> = {
  6: { kind: "namespace", fields: ["crate_name", "name"] },
  8: { kind: "udl_file", fields: ["module_path", "namespace", "file_stub"] },
};
const METADATA_WINDOW_BYTES = 1024;
const BODY_WINDOW_BYTES = 16;
/** UniFFI 0.25 changed the UDL scaffold prefix from the namespace to the crate. */
const FIRST_CRATE_SCOPED_CONTRACT_VERSION = 24;

// The shared native readers name 32-bit x86 `386`.
const X86 = new Set(["amd64", "x86_64", "x86", "386", "i386", "i686"]);
const ARM64 = new Set(["arm64", "aarch64"]);
/** `endbr64` and `endbr32`, which CET builds put before a function body. */
const ENDBR = [0xfa, 0xfb];

/**
 * A function body that returns one constant, as UniFFI's contract-version
 * and checksum functions compile: `mov eax, imm32` or `mov ax, imm16` then
 * `ret` on x86, `movz w0, #imm16` then `ret` on arm64.
 */
const constantReturn = (
  bytes: Buffer | null,
  architecture: string,
): number | null => {
  if (bytes === null) return null;
  const reader = new BinaryReader(bytes, true, UNIFFI_LIBRARY_FORMAT);
  if (X86.has(architecture)) {
    let at = 0;
    if (
      bytes.length >= 4 &&
      reader.u8(0) === 0xf3 &&
      reader.u8(1) === 0x0f &&
      reader.u8(2) === 0x1e &&
      ENDBR.includes(reader.u8(3))
    )
      at = 4;
    if (
      bytes.length >= at + 6 &&
      reader.u8(at) === 0xb8 &&
      reader.u8(at + 5) === 0xc3
    )
      return reader.u32(at + 1);
    if (
      bytes.length >= at + 5 &&
      reader.u8(at) === 0x66 &&
      reader.u8(at + 1) === 0xb8 &&
      reader.u8(at + 4) === 0xc3
    )
      return reader.u16(at + 2);
    return null;
  }
  if (ARM64.has(architecture) && bytes.length >= 8) {
    const move = reader.u32(0);
    if (
      (move & 0xffe0001f) >>> 0 === 0x52800000 &&
      reader.u32(4) === 0xd65f03c0
    )
      return (move >>> 5) & 0xffff;
  }
  return null;
};

/**
 * A legacy owner, null when a competing crate's contract is unknown, or
 * undefined without legacy evidence. `contracts` holds every discovered
 * namespace, null where its contract is missing or unreadable.
 */
const legacyUdlOwner = (
  contracts: ReadonlyMap<string, number | null>,
  namespace: string | undefined,
  crate: string | undefined,
): string | null | undefined => {
  const version =
    namespace === undefined ? undefined : contracts.get(namespace);
  // An unreadable namespace contract is still legacy evidence when no crate
  // scaffolding competes for the metadata. A crate named like that namespace
  // is the same owner, not a competitor, and its layout stays unknown; a
  // verified legacy contract still decides the layout below.
  if (
    version === undefined ||
    (version === null && crate === namespace) ||
    (version !== null && version >= FIRST_CRATE_SCOPED_CONTRACT_VERSION)
  )
    return undefined;
  const crateVersion = crate === undefined ? undefined : contracts.get(crate);
  if (crateVersion === null) return null;
  return crateVersion === undefined ||
    crateVersion < FIRST_CRATE_SCOPED_CONTRACT_VERSION
    ? namespace
    : undefined;
};

/** A uniffi_meta buffer's kind and, for the kinds decoded, its string fields. */
const metadataBuffer = (
  bytes: Buffer | null,
  contracts: ReadonlyMap<string, number | null>,
): Pick<
  UniffiNamespace["metadata"][number],
  "kind_code" | "kind" | "fields"
> & {
  /** A buffer that could not be read, or a decoded kind whose fields did not fit. */
  readonly failed: boolean;
  readonly legacyOwner?: string | null;
} => {
  if (bytes === null || bytes.length === 0)
    return { kind_code: null, kind: null, fields: {}, failed: true };
  const reader = new BinaryReader(bytes, true, UNIFFI_LIBRARY_FORMAT);
  const code = reader.u8(0);
  const known = METADATA_FIELDS[code];
  if (known === undefined)
    return { kind_code: code, kind: null, fields: {}, failed: false };
  const fields: Record<string, string> = {};
  let at = 1;
  for (const field of known.fields) {
    if (known.kind === "udl_file" && field === "file_stub") {
      // In the earlier layout the second string is already the file stub.
      // Use it only when it identifies a verified namespace-scoped contract.
      const { module_path, namespace: file_stub } = fields;
      const legacyOwner = legacyUdlOwner(contracts, file_stub, module_path);
      if (
        legacyOwner !== undefined &&
        module_path !== undefined &&
        file_stub !== undefined
      )
        return {
          kind_code: code,
          kind: known.kind,
          fields:
            legacyOwner === null ? { module_path } : { module_path, file_stub },
          failed: false,
          legacyOwner,
        };
    }
    // Metadata strings are a one-byte length and UTF-8.
    if (at >= bytes.length)
      return { kind_code: code, kind: null, fields: {}, failed: true };
    const length = reader.u8(at);
    const text =
      at + 1 + length <= bytes.length
        ? decodeUtf8PreservingBomOrNull(reader.range(at + 1, length, field))
        : null;
    if (text === null)
      return { kind_code: code, kind: null, fields: {}, failed: true };
    fields[field] = text;
    at += 1 + length;
  }
  return { kind_code: code, kind: known.kind, fields, failed: false };
};

/** A prime modulus for the two polynomial hashes below; products stay safe integers. */
const HASH_MODULUS = 1_000_000_007;
const HASH_BASES = [131, 257] as const;

/** Two polynomial hashes of a text span, as one safe-integer key. */
const hashKey = (first: number, second: number): number =>
  first * 0x200000 + (second % 0x200000);

/**
 * Known words indexed by their hashes, so the words that start a text at a
 * given position are found in one pass over the text: the cost grows with
 * the text's length, and the index holds one entry per word.
 */
class PrefixIndex {
  readonly #words = new Map<number, string[]>();

  constructor(words: Iterable<string> = []) {
    for (const word of words) this.add(word);
  }

  add(word: string): void {
    let first = 0;
    let second = 0;
    for (let at = 0; at < word.length; at += 1) {
      const code = word.charCodeAt(at);
      first = (first * HASH_BASES[0] + code) % HASH_MODULUS;
      second = (second * HASH_BASES[1] + code) % HASH_MODULUS;
    }
    const key = hashKey(first, second);
    const bucket = this.#words.get(key);
    if (bucket === undefined) this.#words.set(key, [word]);
    else if (!bucket.includes(word)) bucket.push(word);
  }

  /**
   * Up to `limit` stored words that `text` spells from `start` and follows
   * with an underscore, or ends after when `atEnd` allows; longest first.
   */
  wordsAt(
    text: string,
    start: number,
    atEnd = false,
    limit = 2,
    /** Only spans ending here are candidates; checked before any comparison. */
    endsWell: (end: number) => boolean = () => true,
  ): string[] {
    const hits: { readonly end: number; readonly key: number }[] = [];
    let first = 0;
    let second = 0;
    for (let at = start; ; at += 1) {
      const end = at === text.length;
      if (at > start && (end ? atEnd : text[at] === "_") && endsWell(at)) {
        const key = hashKey(first, second);
        if (this.#words.has(key)) hits.push({ end: at, key });
      }
      if (end) break;
      const code = text.charCodeAt(at);
      first = (first * HASH_BASES[0] + code) % HASH_MODULUS;
      second = (second * HASH_BASES[1] + code) % HASH_MODULUS;
    }
    // Only the longest few matches are confirmed, so a long text with many
    // short known prefixes is still compared once per reported word.
    const found: string[] = [];
    for (let index = hits.length - 1; index >= 0; index -= 1) {
      const { end, key } = hits[index]!;
      const word = this.#words
        .get(key)!
        .find(
          (candidate) =>
            candidate.length === end - start &&
            text.startsWith(candidate, start),
        );
      if (word === undefined) continue;
      found.push(word);
      if (found.length >= limit) break;
    }
    return found;
  }
}

const CALLABLE =
  /^(func|method|constructor|free|clone|init_callback_vtable|init_callback)_(.+)$/u;
const CHECKSUM = /^(func|method|constructor)_(.+)$/u;

/**
 * Group a library's UniFFI exports by namespace: objects with their
 * constructors and methods, functions, callback interfaces, the contract
 * version and each item's checksum, and the metadata buffers it embeds.
 * Nothing is called: constants are read from function bodies that return
 * only that constant.
 */
export const decodeUniffiLibrary = (
  exports: readonly UniffiExport[],
  read: UniffiByteRead,
  architecture: string,
  maxTextBytes: number,
  /** Why the export table itself was read only in part, if it was. */
  exportOmissions: readonly string[] = [],
): Pick<UniffiLibrary, "namespaces" | "coverage" | "limitations"> => {
  let textBytes = 0;
  const charge = (...values: readonly string[]): void => {
    for (const value of values) textBytes += Buffer.byteLength(value, "utf8");
    if (textBytes > maxTextBytes)
      throw decodeLimit(
        UNIFFI_LIBRARY_FORMAT,
        `The report needs more than max_text_bytes=${String(maxTextBytes)} bytes of text`,
        { name: "max_text_bytes", maximum: maxTextBytes },
      );
  };
  const bytesAt = (address: bigint | null, length: number): Buffer | null =>
    address === null ? null : read(address, length);

  // Namespaces come from their contract-version function, else from the
  // first `_fn_` or `_checksum_` scaffolding name.
  const names = new Set<string>();
  const namespaceIndex = new PrefixIndex();
  const addNamespace = (name: string): void => {
    names.add(name);
    namespaceIndex.add(name);
  };
  const contracts = new Map<string, number | null>();
  let unreadableConstants = 0;
  for (const { name, address } of exports) {
    const namespace = /^ffi_(.+)_uniffi_contract_version$/u.exec(name)?.[1];
    if (namespace === undefined) continue;
    addNamespace(namespace);
    const version = constantReturn(
      bytesAt(address, BODY_WINDOW_BYTES),
      architecture,
    );
    if (version === null) unreadableConstants += 1;
    contracts.set(namespace, version);
  }
  /**
   * The known namespace `name` starts with after `prefix`: the longest one
   * whose remainder has a scaffolding shape, so a namespace ending in `_fn`
   * cannot take another namespace's `fn_` symbols.
   */
  const namespaceAfter = (name: string, prefix: string): string | undefined => {
    if (!name.startsWith(prefix)) return undefined;
    // Every span followed by a scaffolding shape is a candidate, however
    // many there are; the shape is checked before any word is compared.
    const shaped =
      prefix === "uniffi_"
        ? namespaceIndex.wordsAt(
            name,
            prefix.length,
            false,
            1,
            (end) =>
              name.startsWith("_fn_", end) ||
              name.startsWith("_checksum_", end),
          )
        : [];
    return (
      shaped[0] ?? namespaceIndex.wordsAt(name, prefix.length, false, 1)[0]
    );
  };
  for (const { name } of exports) {
    const scaffolding = /^uniffi_(.+?)_(?:fn|checksum)_/u.exec(name);
    if (
      scaffolding?.[1] !== undefined &&
      namespaceAfter(name, "uniffi_") === undefined
    )
      addNamespace(scaffolding[1]);
  }
  const ordered = [...names];
  /** Every discovered namespace's contract, null where none was read. */
  const knownContracts = new Map(
    ordered.map((name) => [name, contracts.get(name) ?? null]),
  );
  /** Upper-cased namespaces, as UNIFFI_META symbol names spell them. */
  const upperNames = new Map(ordered.map((name) => [name.toUpperCase(), name]));
  const upperNamespaces = new PrefixIndex(upperNames.keys());

  interface Draft {
    readonly contract: number | null;
    metadata: UniffiNamespace["metadata"];
    callables: {
      kind: string;
      rest: string;
      symbol: string;
      address: bigint | null;
    }[];
    checksums: Map<string, number | null>;
    runtime: number;
    unclassified: string[];
  }
  const drafts = new Map<string, Draft>(
    ordered.map((name) => [
      name,
      {
        contract: contracts.get(name) ?? null,
        metadata: [],
        callables: [],
        checksums: new Map(),
        runtime: 0,
        unclassified: [],
      },
    ]),
  );
  /**
   * A metadata symbol names its namespace right after `UNIFFI_META_`, or
   * after the NAMESPACE or UDL kind that leads it.
   */
  const metadataOwner = (symbol: string): string | undefined => {
    const starts = [
      "UNIFFI_META_",
      "UNIFFI_META_NAMESPACE_",
      "UNIFFI_META_UDL_",
    ]
      .filter((prefix) => symbol.startsWith(prefix))
      .map(({ length }) => length);
    const owner = starts
      .flatMap((start) => upperNamespaces.wordsAt(symbol, start, true))
      .sort((left, right) => right.length - left.length)[0];
    return owner === undefined ? undefined : upperNames.get(owner);
  };
  let uniffiExports = 0;
  let unreadableMetadata = 0;
  let unsupportedMetadata = 0;
  let unassignedMetadata = 0;
  let ambiguousMetadata = 0;
  let ambiguousOwners = 0;

  for (const { name, address } of exports) {
    if (name.startsWith("UNIFFI_META_")) {
      uniffiExports += 1;
      const { failed, legacyOwner, ...decoded } = metadataBuffer(
        bytesAt(address, METADATA_WINDOW_BYTES),
        knownContracts,
      );
      if (failed) unreadableMetadata += 1;
      else if (decoded.kind === null) unsupportedMetadata += 1;
      const crate = decoded.fields.crate_name ?? decoded.fields.module_path;
      const legacyAssignment =
        legacyOwner !== undefined
          ? legacyOwner
          : decoded.kind === "namespace"
            ? legacyUdlOwner(knownContracts, decoded.fields.name, crate)
            : undefined;
      if (legacyAssignment === null) {
        ambiguousMetadata += 1;
        continue;
      }
      const owner = legacyAssignment ?? crate ?? metadataOwner(name);
      const draft = owner === undefined ? undefined : drafts.get(owner);
      if (draft === undefined) {
        unassignedMetadata += 1;
        continue;
      }
      charge(name, ...Object.values(decoded.fields));
      draft.metadata.push({ symbol: name, ...decoded });
      continue;
    }
    const namespace =
      namespaceAfter(name, "uniffi_") ?? namespaceAfter(name, "ffi_");
    if (namespace === undefined) continue;
    const draft = drafts.get(namespace)!;
    uniffiExports += 1;
    if (name === `ffi_${namespace}_uniffi_contract_version`) continue;
    if (name.startsWith(`ffi_${namespace}_`)) {
      draft.runtime += 1;
      continue;
    }
    const tail = name.slice(`uniffi_${namespace}_`.length);
    const checksum = tail.startsWith("checksum_")
      ? CHECKSUM.exec(tail.slice("checksum_".length))
      : null;
    if (checksum?.[1] !== undefined && checksum[2] !== undefined) {
      const value = constantReturn(
        bytesAt(address, BODY_WINDOW_BYTES),
        architecture,
      );
      if (value === null) unreadableConstants += 1;
      draft.checksums.set(`${checksum[1]}_${checksum[2]}`, value);
      continue;
    }
    const callable = tail.startsWith("fn_")
      ? CALLABLE.exec(tail.slice("fn_".length))
      : null;
    if (callable?.[1] !== undefined && callable[2] !== undefined) {
      draft.callables.push({
        kind: callable[1],
        rest: callable[2],
        symbol: name,
        address,
      });
      continue;
    }
    charge(name);
    draft.unclassified.push(name);
  }

  const namespaces: UniffiNamespace[] = [];
  for (const [name, draft] of drafts) {
    // Objects are named by their free and clone functions; a method or
    // constructor belongs to the longest object name its symbol starts with.
    const objectNames = [
      ...new Set(
        draft.callables
          .filter(({ kind }) => kind === "free" || kind === "clone")
          .map(({ rest }) => rest),
      ),
    ].sort((left, right) => right.length - left.length);
    const objects = new Map(
      objectNames.map((object) => [
        object,
        {
          name: object,
          constructors: [] as UniffiNamespace["functions"],
          methods: [] as UniffiNamespace["functions"],
          free: false,
          clone: false,
        },
      ]),
    );
    const objectIndex = new PrefixIndex(objectNames);
    const functions: UniffiNamespace["functions"] = [];
    const callbacks: UniffiNamespace["callback_interfaces"] = [];
    for (const { kind, rest, symbol } of draft.callables) {
      charge(symbol, rest);
      if (kind === "free" || kind === "clone") {
        const object = objects.get(rest)!;
        object[kind] = true;
        continue;
      }
      if (kind === "init_callback_vtable" || kind === "init_callback") {
        callbacks.push({ name: rest, symbol });
        continue;
      }
      const item = {
        name: rest,
        symbol,
        checksum: draft.checksums.get(`${kind}_${rest}`) ?? null,
      };
      if (kind === "func") {
        functions.push(item);
        continue;
      }
      // Names alone cannot tell `a_b_c` apart as object `a` method `b_c`
      // or object `a_b` method `c`; the longest object is chosen and counted.
      const owners = objectIndex.wordsAt(rest, 0);
      if (owners.length > 1) ambiguousOwners += 1;
      const owner = owners[0];
      if (owner === undefined) {
        draft.unclassified.push(symbol);
        continue;
      }
      const member = { ...item, name: rest.slice(owner.length + 1) };
      objects
        .get(owner)!
        [kind === "method" ? "methods" : "constructors"].push(member);
    }
    charge(name);
    namespaces.push({
      name,
      contract_version: draft.contract,
      metadata: draft.metadata,
      objects: [...objects.values()].sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      ),
      functions,
      callback_interfaces: callbacks,
      runtime_symbols: draft.runtime,
      unclassified_symbols: draft.unclassified,
    });
  }
  namespaces.sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );

  const limitations: string[] = [];
  const coverage = new CoverageAccumulator().recordComplete();
  if (namespaces.length === 0)
    limitations.push(
      "No UniFFI scaffolding exports were found; the library may not use UniFFI or may hide its symbols.",
    );
  if (unreadableConstants > 0) {
    limitations.push(
      `${String(unreadableConstants)} contract version or checksum function(s) do not compile to a single constant return this reader decodes; their values are null.`,
    );
    coverage.recordOmission("undecoded constants");
  }
  if (ambiguousMetadata > 0) {
    limitations.push(
      String(ambiguousMetadata) +
        " UNIFFI_META symbol(s) could belong to either of two namespaces because a competing contract is missing or unreadable. Their metadata is not listed.",
    );
    coverage.recordOmission("ambiguous metadata owners");
  }
  if (unassignedMetadata > 0) {
    limitations.push(
      `${String(unassignedMetadata)} UNIFFI_META symbol(s) name no namespace found in the exports and are not listed.`,
    );
    coverage.recordOmission("unassigned metadata");
  }
  const unclassified = namespaces.reduce(
    (total, { unclassified_symbols }) => total + unclassified_symbols.length,
    0,
  );
  if (unclassified > 0) {
    limitations.push(
      `${String(unclassified)} namespace symbol(s) follow no known UniFFI scaffolding shape and are listed unclassified.`,
    );
    coverage.recordOmission("unclassified symbols");
  }
  if (unsupportedMetadata > 0)
    limitations.push(
      "Metadata buffers other than NAMESPACE and UDL_FILE are listed by kind code; their fields are not decoded.",
    );
  if (unreadableMetadata > 0) {
    limitations.push(
      `${String(unreadableMetadata)} UNIFFI_META buffer(s) could not be read or decoded where their symbols point.`,
    );
    coverage.recordOmission("unreadable metadata");
  }
  for (const reason of exportOmissions) {
    limitations.push(`The export table was read in part: ${reason}`);
    coverage.recordOmission("partial export table");
  }
  if (ambiguousOwners > 0) {
    limitations.push(
      `${String(ambiguousOwners)} method(s) or constructor(s) start with more than one object name; each is listed under the longest, which the symbol names alone cannot confirm.`,
    );
    coverage.recordOmission("ambiguous owners");
  }
  return {
    namespaces,
    coverage: {
      status: coverage.finalizeKnown(),
      exports: exports.length,
      uniffi_exports: uniffiExports,
    },
    limitations,
  };
};

/** Export issues carried into the report; the rest are counted. */
const EXPORT_ISSUES_LISTED = 8;

/** Why a partial export table is partial: its issues, then its limitations. */
const exportOmissions = (table: {
  readonly coverage: { readonly status: string };
  readonly issues: readonly {
    readonly code: string;
    readonly message: string;
  }[];
  readonly limitations: readonly string[];
}): string[] => {
  if (table.coverage.status === "complete") return [];
  const listed = boundedList(table.issues, EXPORT_ISSUES_LISTED);
  const reasons = [
    ...listed.items.map(({ code, message }) => `${code}: ${message}`),
    ...(listed.omitted > 0
      ? [`${String(listed.omitted)} more export issue(s) are not listed.`]
      : []),
  ];
  return reasons.length > 0
    ? reasons
    : table.limitations.length > 0
      ? [...table.limitations]
      : [`export coverage is ${table.coverage.status}`];
};

/**
 * Read a PE or ELF library's exports and decode its UniFFI interface. Export
 * addresses are mapped to file bytes through the image's own declarations.
 */
export const readUniffiLibrary = (
  bytes: Buffer,
  artifact: UniffiLibrary["artifact"],
  limits: Pick<
    UniffiLibraryLimits,
    "max_entries" | "max_structure_bytes" | "max_text_bytes"
  >,
): UniffiLibrary => {
  const structureBytes =
    limits.max_structure_bytes ?? DEFAULT_NATIVE_STRUCTURE_BYTES;
  const container = hasElfMagic(bytes)
    ? readElfImage(bytes, "inspect_uniffi_library", { structureBytes })
    : readBinaryContainer(bytes, "inspect_uniffi_library");
  if (container.format !== "pe" && container.format !== "elf")
    throw new BinaryFormatFailure(
      "unsupported",
      "Only PE and ELF libraries are supported",
    );
  const table = parseNativeExports(bytes, artifact, {
    rows: limits.max_entries,
    structureBytes,
    textBytes: limits.max_text_bytes,
  });
  // One index answers every read, with the zero-filled ranges that make an
  // overlapping file mapping ambiguous.
  const mappings = createFileMappingIndex(
    imageFileMappings(container),
    container.zero_fills,
  );
  // A body or metadata buffer may end near its mapping's end: read the
  // longest mapped prefix. An ambiguous address reads as unknown.
  const read: UniffiByteRead = (address, length) => {
    let mapped: ReturnType<typeof mappings.prefix>;
    try {
      mapped = mappings.prefix(address, length);
    } catch (cause: unknown) {
      if (cause instanceof BinaryMappingFailure) return null;
      throw cause;
    }
    return mapped === null || mapped.size === 0
      ? null
      : bytes.subarray(mapped.offset, mapped.offset + mapped.size);
  };
  const exports: UniffiExport[] = [];
  for (const row of table.exports) {
    if (row.name === null) continue;
    const address = "value" in row ? row.value : row.address;
    exports.push({
      name: row.name,
      address: address === null ? null : BigInt(address),
    });
  }
  return {
    artifact,
    format: container.format,
    architecture: container.architecture,
    ...decodeUniffiLibrary(
      exports,
      read,
      container.architecture,
      limits.max_text_bytes,
      // Rows the export reader could not read are missing here too.
      exportOmissions(table),
    ),
  };
};
