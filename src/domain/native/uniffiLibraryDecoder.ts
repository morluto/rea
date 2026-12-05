import {
  BinaryFormatFailure,
  BinaryReader,
  imageFileMappings,
} from "../binaryContainer.js";
import { resolveMappedFileOffset } from "../virtualFileMapping.js";
import { DEFAULT_ELF_EXPORT_TABLE_LIMITS } from "./elfDynamicExportTables.js";
import { parseNativeExports } from "./nativeExportParser.js";
import { readBinaryContainer } from "./readBinaryContainer.js";
import { CoverageAccumulator } from "../coverageAccumulator.js";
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

const X86 = new Set(["amd64", "x86_64", "x86", "i386", "i686"]);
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

/** A uniffi_meta buffer's kind and, for the kinds decoded, its string fields. */
const metadataBuffer = (
  bytes: Buffer | null,
): Pick<
  UniffiNamespace["metadata"][number],
  "kind_code" | "kind" | "fields"
> => {
  if (bytes === null || bytes.length === 0)
    return { kind_code: null, kind: null, fields: {} };
  const reader = new BinaryReader(bytes, true, UNIFFI_LIBRARY_FORMAT);
  const code = reader.u8(0);
  const known = METADATA_FIELDS[code];
  if (known === undefined) return { kind_code: code, kind: null, fields: {} };
  const fields: Record<string, string> = {};
  let at = 1;
  for (const field of known.fields) {
    // Metadata strings are a one-byte length and UTF-8.
    if (at >= bytes.length) return { kind_code: code, kind: null, fields: {} };
    const length = reader.u8(at);
    const text =
      at + 1 + length <= bytes.length
        ? decodeUtf8PreservingBomOrNull(reader.range(at + 1, length, field))
        : null;
    if (text === null) return { kind_code: code, kind: null, fields: {} };
    fields[field] = text;
    at += 1 + length;
  }
  return { kind_code: code, kind: known.kind, fields };
};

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
  for (const { name } of exports) {
    const contract = /^ffi_(.+)_uniffi_contract_version$/u.exec(name);
    if (contract?.[1] !== undefined) names.add(contract[1]);
  }
  for (const { name } of exports) {
    const scaffolding = /^uniffi_(.+?)_(?:fn|checksum)_/u.exec(name);
    if (
      scaffolding?.[1] !== undefined &&
      ![...names].some((known) => name.startsWith(`uniffi_${known}_`))
    )
      names.add(scaffolding[1]);
  }
  // A longer namespace claims its symbols before a prefix of it.
  const ordered = [...names].sort((left, right) => right.length - left.length);

  interface Draft {
    contract: number | null;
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
        contract: null,
        metadata: [],
        callables: [],
        checksums: new Map(),
        runtime: 0,
        unclassified: [],
      },
    ]),
  );
  let uniffiExports = 0;
  let unassignedMetadata = 0;
  let unreadableConstants = 0;
  let ambiguousOwners = 0;

  for (const { name, address } of exports) {
    if (name.startsWith("UNIFFI_META_")) {
      uniffiExports += 1;
      const decoded = metadataBuffer(bytesAt(address, METADATA_WINDOW_BYTES));
      const owner =
        decoded.fields.namespace ??
        decoded.fields.name ??
        ordered.find((namespace) =>
          name.includes(`_${namespace.toUpperCase()}`),
        );
      const draft = owner === undefined ? undefined : drafts.get(owner);
      if (draft === undefined) {
        unassignedMetadata += 1;
        continue;
      }
      charge(name, ...Object.values(decoded.fields));
      draft.metadata.push({ symbol: name, ...decoded });
      continue;
    }
    const namespace = ordered.find(
      (candidate) =>
        name.startsWith(`uniffi_${candidate}_`) ||
        name.startsWith(`ffi_${candidate}_`),
    );
    if (namespace === undefined) continue;
    const draft = drafts.get(namespace)!;
    uniffiExports += 1;
    if (name === `ffi_${namespace}_uniffi_contract_version`) {
      draft.contract = constantReturn(
        bytesAt(address, BODY_WINDOW_BYTES),
        architecture,
      );
      if (draft.contract === null) unreadableConstants += 1;
      continue;
    }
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
      const owners = objectNames.filter((object) =>
        rest.startsWith(`${object}_`),
      );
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
  if (
    namespaces.some(({ metadata }) =>
      metadata.some(({ kind }) => kind === null),
    )
  )
    limitations.push(
      "Metadata buffers other than NAMESPACE and UDL_FILE are listed by kind code; their fields are not decoded.",
    );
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

/**
 * Read a PE or ELF library's exports and decode its UniFFI interface. Export
 * addresses are mapped to file bytes through the image's own declarations.
 */
export const readUniffiLibrary = (
  bytes: Buffer,
  artifact: UniffiLibrary["artifact"],
  limits: Pick<UniffiLibraryLimits, "max_entries" | "max_text_bytes">,
): UniffiLibrary => {
  const container = readBinaryContainer(bytes, "inspect_uniffi_library");
  if (container.format !== "pe" && container.format !== "elf")
    throw new BinaryFormatFailure(
      "unsupported",
      "Only PE and ELF libraries are supported",
    );
  const table = parseNativeExports(bytes, artifact, {
    ...DEFAULT_ELF_EXPORT_TABLE_LIMITS,
    rows: limits.max_entries,
    textBytes: limits.max_text_bytes,
  });
  const mappings = imageFileMappings(container);
  // Bodies and metadata buffers may end near a mapping's end: read less.
  const read: UniffiByteRead = (address, length) => {
    for (let size = length; size > 0; size = Math.floor(size / 2)) {
      const mapped = resolveMappedFileOffset(mappings, address, size);
      if (mapped.ok) return bytes.subarray(mapped.value, mapped.value + size);
    }
    return null;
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
    ),
  };
};
