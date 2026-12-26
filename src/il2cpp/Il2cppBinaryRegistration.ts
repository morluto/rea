import {
  BinaryFormatFailure,
  readUint32At,
} from "../domain/binaryContainer.js";
import {
  DEFAULT_IL2CPP_MODULE_ARRAY_CANDIDATES,
  DEFAULT_IL2CPP_NATIVE_CANDIDATES,
} from "../domain/il2cpp/il2cppMetadata.js";
import {
  IL2CPP_MODULE_ARRAY_CANDIDATES_LIMIT,
  IL2CPP_NATIVE_CANDIDATES_LIMIT,
  Il2cppBinaryFormatFailure,
} from "./Il2cppBinaryFormat.js";
import {
  isMapped,
  hasPointerArrayCoverage,
  readPointer,
  readSlot,
  readUInt32,
  type NativeImage,
} from "./Il2cppBinaryImage.js";
import type { Il2cppMetadataDecoded } from "./Il2cppMetadataFile.js";
import {
  IL2CPP_TYPE_KIND_MAX,
  il2cppTypeKind,
  isDefinitionTypeKind,
} from "./Il2cppBinaryTypes.js";
import type { Il2cppCodeGenModule } from "./Il2cppBinaryFile.js";
const SCAN_BYTES = 65536;

const hasLegacyMachoFixups = (image: NativeImage): boolean =>
  image.machoPointerFixups !== undefined &&
  image.machoPointerFixups.kind !== "none";

interface FastRawOverlay {
  readonly hasWrite: (relStart: number, width: number) => boolean;
}

const NO_OVERLAY_WRITES: FastRawOverlay = { hasWrite: () => false };

const createFastRawOverlay = (
  image: NativeImage,
  rawBytes: NativeImage["stored"]["bytes"],
) => {
  const legacyFixups = hasLegacyMachoFixups(image);
  return (mapping: {
    readonly address: bigint;
    readonly offset: number;
    readonly size: number;
  }): FastRawOverlay | null => {
    const rawBytesLength = rawBytes.length;
    if (
      legacyFixups ||
      !image.stored.little ||
      mapping.offset < 0 ||
      mapping.offset + mapping.size > rawBytesLength
    )
      return null;
    const overlay = image.elfPointerOverlay;
    if (overlay === undefined) return NO_OVERLAY_WRITES;
    const intervals = overlay.writeIntervalsIn(mapping.address, mapping.size);
    if (intervals.length === 0) return NO_OVERLAY_WRITES;
    let cursor = 0;
    return {
      hasWrite(relStart: number, width: number): boolean {
        const relEnd = relStart + width;
        while (cursor < intervals.length && intervals[cursor]!.end <= relStart)
          cursor += 1;
        return cursor < intervals.length && intervals[cursor]!.start < relEnd;
      },
    };
  };
};

interface AddressLaneFilter {
  readonly lo32: ReadonlySet<number>;
  readonly singleHi32: number | null;
}

const createAddressLaneFilter = (
  addresses: Iterable<bigint>,
): AddressLaneFilter => {
  const lo32 = new Set<number>();
  let singleHi32: number | null = null;
  let multipleHi = false;
  for (const address of addresses) {
    if (address < 0n || address > 0xffffffff_ffffffffn) continue;
    lo32.add(Number(address & 0xffffffffn));
    if (!multipleHi) {
      const hi = Number((address >> 32n) & 0xffffffffn);
      if (singleHi32 === null) singleHi32 = hi;
      else if (singleHi32 !== hi) multipleHi = true;
    }
  }
  return { lo32, singleHi32: multipleHi ? null : singleHi32 };
};

const matchesAddressLane = (
  filter: AddressLaneFilter,
  bytes: Buffer,
  offset: number,
): boolean => {
  if (
    filter.singleHi32 !== null &&
    readUint32At(bytes, offset + 4, true) !== filter.singleHi32
  )
    return false;
  return filter.lo32.has(readUint32At(bytes, offset, true));
};

const unresolvedPointerMatcher = (
  image: NativeImage,
  candidates: Iterable<bigint>,
  candidateCounts?: (candidate: bigint) => Iterable<number>,
  maxNativeCandidates: number = DEFAULT_IL2CPP_NATIVE_CANDIDATES,
): ((
  address: bigint,
  raw: bigint,
  count?: number,
) => number | null | undefined) => {
  const fixups = image.machoPointerFixups;
  if (fixups === undefined) return () => undefined;
  const values = [...candidates];
  const masks = new Map<
    bigint,
    Map<bigint, { counts: Set<number>; minimum: number }>
  >();
  const maximumEntries = Math.min(8 * maxNativeCandidates, 524_288);
  let indexedEntries = 0;
  return (address, raw, count) => {
    if (!fixups.hasUnresolvedLegacyBytes(address, 8)) return undefined;
    let knownMask = 0n;
    for (let byte = 0; byte < 8; byte++)
      if (!fixups.hasUnresolvedLegacyBytes(address + BigInt(byte), 1))
        knownMask |= 0xffn << BigInt(byte * 8);
    let matches = masks.get(knownMask);
    if (matches === undefined) {
      const index = new Map<bigint, { counts: Set<number>; minimum: number }>();
      let entries = 0;
      for (const candidate of values) {
        const key = candidate & knownMask;
        let candidateSet = index.get(key);
        if (candidateSet === undefined) {
          candidateSet = {
            counts: new Set(),
            minimum: Number.POSITIVE_INFINITY,
          };
          index.set(key, candidateSet);
          entries++;
        }
        for (const value of candidateCounts?.(candidate) ?? [])
          if (!candidateSet.counts.has(value)) {
            candidateSet.counts.add(value);
            candidateSet.minimum = Math.min(candidateSet.minimum, value);
            entries++;
          }
        if (entries > maximumEntries - indexedEntries)
          throw new Il2cppBinaryFormatFailure(
            "native-index-capacity",
            `unresolved pointer candidate matcher exceeds ${String(maximumEntries)} entries`,
            maxNativeCandidates,
            "entries",
            IL2CPP_NATIVE_CANDIDATES_LIMIT,
          );
      }
      matches = index;
      indexedEntries += entries;
      masks.set(knownMask, matches);
    }
    const candidateSet = matches.get(raw & knownMask);
    if (candidateSet === undefined) return undefined;
    if (candidateCounts === undefined) return null;
    if (count !== undefined)
      return candidateSet.counts.has(count) ? count : undefined;
    return candidateSet.minimum;
  };
};

interface NameTrie {
  readonly next: Map<number, NameTrie>;
  readonly owners: number[];
}

function* nameAddresses(
  image: NativeImage,
  names: readonly string[],
  maxNativeCandidates: number,
): Generator<void, Map<bigint, readonly number[]>> {
  const root: NameTrie = { next: new Map(), owners: [] };
  let nodes = 1,
    work = 0;
  for (const [index, name] of names.entries()) {
    if (++work % 256 === 0) yield;
    if (name === "") continue;
    if (Buffer.byteLength(name) > maxNativeCandidates)
      throw new Il2cppBinaryFormatFailure(
        "native-index-capacity",
        `module-name trie exceeds its ${maxNativeCandidates}-node workspace`,
        maxNativeCandidates,
        "entries",
        IL2CPP_NATIVE_CANDIDATES_LIMIT,
      );
    let node = root;
    const bytes = Buffer.from(name, "utf8");
    for (let at = bytes.length - 1; at >= 0; at--) {
      if (++work % 4096 === 0) yield;
      let next = node.next.get(bytes[at]!);
      if (next === undefined) {
        if (nodes >= maxNativeCandidates)
          throw new Il2cppBinaryFormatFailure(
            "native-index-capacity",
            `module-name trie exceeds its ${maxNativeCandidates}-node workspace`,
            maxNativeCandidates,
            "entries",
            IL2CPP_NATIVE_CANDIDATES_LIMIT,
          );
        next = { next: new Map(), owners: [] };
        node.next.set(bytes[at]!, next);
        nodes++;
      }
      node = next;
    }
    node.owners.push(index);
  }
  const found = new Map<bigint, readonly number[]>();
  for (const mapping of image.container.mappings) {
    const region = image.stored.range(
      mapping.offset,
      mapping.size,
      "module-name load range",
    );
    for (let chunk = 0; chunk < region.length; chunk += SCAN_BYTES) {
      yield;
      const part = region.subarray(
        chunk,
        Math.min(chunk + SCAN_BYTES, region.length),
      );
      for (
        let end = part.indexOf(0);
        end >= 0;
        end = part.indexOf(0, end + 1)
      ) {
        let node: NameTrie | undefined = root;
        for (let at = chunk + end - 1; at >= 0; at--) {
          if (++work % 4096 === 0) yield;
          node = node.next.get(region[at]!);
          if (node === undefined) break;
          if (node.owners.length === 0) continue;
          const address = mapping.address + BigInt(at);
          if (image.elfPointerOverlay?.hasWrites(address, chunk + end - at + 1))
            continue;
          if (!found.has(address) && found.size >= maxNativeCandidates)
            throw new Il2cppBinaryFormatFailure(
              "native-index-capacity",
              `native name-address index exceeds ${maxNativeCandidates} entries`,
              maxNativeCandidates,
              "entries",
              IL2CPP_NATIVE_CANDIDATES_LIMIT,
            );
          found.set(address, node.owners);
        }
      }
    }
  }
  return found;
}

function* imageMethodCounts(
  metadata: Il2cppMetadataDecoded,
): Generator<void, number[]> {
  const counts: number[] = [];
  for (const image of metadata.images) {
    yield;
    let total = 0;
    for (let offset = 0; offset < image.type_count; offset++) {
      if (offset % 256 === 0) yield;
      total += metadata.types[image.type_start + offset]!.method_count;
    }
    counts.push(total);
  }
  return counts;
}

export function* findModules(
  image: NativeImage,
  metadata: Il2cppMetadataDecoded,
  maxNativeCandidates: number = DEFAULT_IL2CPP_NATIVE_CANDIDATES,
): Generator<void, Il2cppCodeGenModule[]> {
  const names = yield* nameAddresses(
    image,
    metadata.images.map((entry) => entry.name),
    maxNativeCandidates,
  );
  const counts = yield* imageMethodCounts(metadata);
  const countSet = new Set(counts);
  const minimumCount = counts.reduce(
    (minimum, count) => Math.min(minimum, count),
    Number.POSITIVE_INFINITY,
  );
  const candidates = new Map<number, Il2cppCodeGenModule[]>();
  const unresolvedName = unresolvedPointerMatcher(
    image,
    names.keys(),
    (name) => (names.get(name) ?? []).map((index) => counts[index]!),
    maxNativeCandidates,
  );
  const rawBytes = image.stored.bytes;
  const overlayForMapping = createFastRawOverlay(image, rawBytes);
  const nameFilter = createAddressLaneFilter(names.keys());
  for (const mapping of image.container.mappings) {
    const start = Number((8n - (mapping.address % 8n)) % 8n);
    const fastRaw = overlayForMapping(mapping);
    for (let at = start; at + 24 <= mapping.size; at += 8) {
      if ((at & 0xffff) < 8) yield;
      const offset = mapping.offset + at;
      if (
        fastRaw !== null &&
        !fastRaw.hasWrite(at, 8) &&
        !matchesAddressLane(nameFilter, rawBytes, offset)
      )
        continue;
      const address = mapping.address + BigInt(at);
      const raw = image.stored.word(offset, 64);
      const elfSlot =
        image.elfPointerOverlay === undefined
          ? undefined
          : readSlot(image, address);
      const unresolvedLegacy =
        image.machoPointerFixups?.hasUnresolvedLegacyBytes(address, 8) === true;
      if (elfSlot === "unknown" || unresolvedLegacy) {
        const count = readUInt32(image, address + 8n);
        let plausibleCount =
          count === "unknown"
            ? minimumCount
            : count !== null && countSet.has(count)
              ? count
              : Number.POSITIVE_INFINITY;
        if (elfSlot !== "unknown" && Number.isFinite(plausibleCount)) {
          const matched = unresolvedName(
            address,
            raw,
            count === "unknown" || count === null ? undefined : count,
          );
          plausibleCount =
            matched === undefined
              ? Number.POSITIVE_INFINITY
              : (matched ?? plausibleCount);
        }
        if (Number.isFinite(plausibleCount)) {
          const pointers = readSlot(image, address + 16n);
          if (
            pointers === "unknown" ||
            (typeof pointers === "bigint" &&
              hasPointerArrayCoverage(image, pointers, plausibleCount))
          )
            throw new Il2cppBinaryFormatFailure(
              "code-gen-modules-not-found",
              "A loader-owned module name pointer could match an additional module record",
            );
        }
      }
      if (unresolvedLegacy) continue;
      if (image.elfPointerOverlay === undefined && !names.has(raw)) continue;
      const target =
        elfSlot === undefined
          ? readPointer(image, address)
          : typeof elfSlot === "bigint"
            ? elfSlot
            : null;
      if (target === null) continue;
      const indices = names.get(target);
      if (indices === undefined) continue;
      let recordOffset: number;
      try {
        recordOffset = image.fileMappings.offset(address, 24);
      } catch (cause) {
        if (cause instanceof BinaryFormatFailure)
          throw new Il2cppBinaryFormatFailure(
            "malformed-container",
            cause.message,
          );
        throw cause;
      }
      if (recordOffset !== offset)
        throw new Il2cppBinaryFormatFailure(
          "malformed-container",
          "code generation module record disagrees with its load mapping",
        );
      let work = 0;
      for (const index of indices) {
        if (++work % 256 === 0) yield;
        const count = readUInt32(image, address + 8n);
        if (count !== "unknown" && count !== counts[index]) continue;
        const pointers = readSlot(image, address + 16n);
        if (pointers === "unknown")
          throw new Il2cppBinaryFormatFailure(
            "code-gen-modules-not-found",
            "A matching module record has an unresolved method pointer array",
          );
        if (pointers === null || pointers === "imported") continue;
        if (!hasPointerArrayCoverage(image, pointers, counts[index]!)) continue;
        if (count === "unknown")
          throw new Il2cppBinaryFormatFailure(
            "code-gen-modules-not-found",
            "A matching module record has an unresolved method count",
          );
        const list = candidates.get(index) ?? [];
        if (list.some((candidate) => candidate.address === address)) continue;
        if (list.length !== 0)
          throw new Il2cppBinaryFormatFailure(
            "ambiguous-code-gen-module",
            `multiple records match code generation module ${metadata.images[index]!.name}`,
          );
        list.push({
          image: index,
          address,
          method_pointer_count: count,
          method_pointers: pointers,
        });
        candidates.set(index, list);
      }
    }
  }
  return metadata.images.map((entry, index) => {
    const list = candidates.get(index) ?? [];
    if (list.length === 0)
      throw new Il2cppBinaryFormatFailure(
        "code-gen-modules-not-found",
        `no code generation module names ${entry.name} with ${counts[index]} method pointers`,
      );
    if (list.length > 1)
      throw new Il2cppBinaryFormatFailure(
        "ambiguous-code-gen-module",
        `${list.length} records match code generation module ${entry.name}`,
      );
    return list[0]!;
  });
}

export function* findCodeRegistration(
  image: NativeImage,
  modules: readonly Il2cppCodeGenModule[],
  maxModuleArrayCandidates: number = DEFAULT_IL2CPP_MODULE_ARRAY_CANDIDATES,
  maxNativeCandidates: number = DEFAULT_IL2CPP_NATIVE_CANDIDATES,
): Generator<void, { readonly field: bigint | null; readonly array: bigint }> {
  const expected = new Set(modules.map((module) => module.address));
  const matches: { field: bigint; array: bigint }[] = [];
  const matchedFields = new Set<bigint>();
  const rawBytes = image.stored.bytes;
  const overlayForMapping = createFastRawOverlay(image, rawBytes);
  const expectedCount = modules.length;
  for (const mapping of image.container.mappings) {
    const start = Number((8n - (mapping.address % 8n)) % 8n);
    const fastRaw = overlayForMapping(mapping);
    for (let at = start; at + 16 <= mapping.size; at += 8) {
      if ((at & 0xffff) < 8) yield;
      if (
        fastRaw !== null &&
        !fastRaw.hasWrite(at, 4) &&
        readUint32At(rawBytes, mapping.offset + at, true) !== expectedCount
      )
        continue;
      const field = mapping.address + BigInt(at);
      const count = readUInt32(image, field);
      if (count !== "unknown" && count !== modules.length) continue;
      const arraySlot = readSlot(image, field + 8n);
      if (arraySlot === "unknown")
        throw new Il2cppBinaryFormatFailure(
          "code-registration-not-found",
          "A possible CodeRegistration has an unresolved module array",
        );
      const array = arraySlot;
      if (
        array === null ||
        array === "imported" ||
        !isMapped(image, array, modules.length * 8)
      )
        continue;
      const seen = new Set<bigint>();
      let uncertain = count === "unknown";
      let viable = true;
      for (let slot = 0; slot < modules.length; slot++) {
        if (slot % 256 === 0) yield;
        const pointer = readSlot(image, array + BigInt(slot * 8));
        if (pointer === "unknown") {
          uncertain = true;
          continue;
        }
        if (
          typeof pointer !== "bigint" ||
          !expected.has(pointer) ||
          seen.has(pointer)
        ) {
          viable = false;
          break;
        }
        seen.add(pointer);
      }
      if (viable && uncertain)
        throw new Il2cppBinaryFormatFailure(
          "code-registration-not-found",
          "A possible CodeRegistration has unresolved candidate fields",
        );
      if (viable && seen.size === modules.length) {
        if (matchedFields.has(field)) continue;
        matchedFields.add(field);
        if (matches.length !== 0)
          throw new Il2cppBinaryFormatFailure(
            "code-registration-not-found",
            "multiple CodeRegistration module tables match",
          );
        matches.push({ field, array });
      }
    }
  }
  const architecture = image.container.architecture;
  if (
    matches.length === 0 &&
    (architecture === "amd64" || architecture === "arm64")
  ) {
    const array = yield* findModuleArrayByCode(
      image,
      expected,
      maxModuleArrayCandidates,
      maxNativeCandidates,
    );
    if (array !== null) return { field: null, array };
  }
  if (matches.length !== 1)
    throw new Il2cppBinaryFormatFailure(
      "code-registration-not-found",
      `${matches.length} CodeRegistration module tables list the ${modules.length} located modules`,
    );
  return matches[0]!;
}

function* findModuleArrayByCode(
  image: NativeImage,
  expected: ReadonlySet<bigint>,
  maxModuleArrayCandidates: number,
  maxNativeCandidates: number,
): Generator<void, bigint | null> {
  const arrays = new Set<bigint>();
  const unresolvedModule = unresolvedPointerMatcher(
    image,
    expected,
    undefined,
    maxNativeCandidates,
  );
  const rawBytes = image.stored.bytes;
  const overlayForMapping = createFastRawOverlay(image, rawBytes);
  const expectedFilter = createAddressLaneFilter(expected);
  let expectedXor = 0n;
  for (const candidate of expected) expectedXor ^= candidate;
  for (const mapping of image.container.mappings) {
    const start = Number((8n - (mapping.address % 8n)) % 8n);
    const fastRaw = overlayForMapping(mapping);
    let runStart = start;
    const lastPosition = new Map<bigint, number>();
    const possible = new Map<number, bigint | null>();
    const occurrences = new Map<bigint, number>();
    const unknownPositions = new Set<number>();
    let possibleXor = 0n;
    let duplicateValues = 0;
    for (let at = start; at + 8 <= mapping.size; at += 8) {
      if ((at & 0xffff) < 8) yield;
      const offset = mapping.offset + at;
      if (
        fastRaw !== null &&
        !fastRaw.hasWrite(at, 8) &&
        !matchesAddressLane(expectedFilter, rawBytes, offset)
      ) {
        if (possible.size !== 0) {
          possible.clear();
          occurrences.clear();
          unknownPositions.clear();
          possibleXor = 0n;
          duplicateValues = 0;
        }
        if (lastPosition.size !== 0) lastPosition.clear();
        runStart = at + 8;
        continue;
      }
      const raw = image.stored.word(offset, 64);
      const address = mapping.address + BigInt(at);
      const elfSlot =
        image.elfPointerOverlay === undefined
          ? undefined
          : readSlot(image, address);
      const unknown =
        elfSlot === "unknown" || unresolvedModule(address, raw) !== undefined;
      const value =
        !unknown && (image.elfPointerOverlay !== undefined || expected.has(raw))
          ? elfSlot === undefined
            ? readPointer(image, address)
            : typeof elfSlot === "bigint"
              ? elfSlot
              : null
          : null;
      if (!unknown && (value === null || !expected.has(value))) {
        possible.clear();
        occurrences.clear();
        unknownPositions.clear();
        possibleXor = 0n;
        duplicateValues = 0;
      } else {
        const candidate = unknown ? null : value;
        possible.set(at, candidate);
        if (candidate === null) unknownPositions.add(at);
        else {
          possibleXor ^= candidate;
          const count = (occurrences.get(candidate) ?? 0) + 1;
          occurrences.set(candidate, count);
          if (count === 2) duplicateValues++;
        }
        const expired = at - expected.size * 8;
        if (possible.has(expired)) {
          const previous = possible.get(expired)!;
          possible.delete(expired);
          if (previous === null) unknownPositions.delete(expired);
          else {
            possibleXor ^= previous;
            const count = occurrences.get(previous)!;
            if (count === 2) duplicateValues--;
            if (count === 1) occurrences.delete(previous);
            else occurrences.set(previous, count - 1);
          }
        }
        if (
          possible.size === expected.size &&
          unknownPositions.size > 0 &&
          duplicateValues === 0
        ) {
          if (unknownPositions.size === 1) {
            const unknownAt = unknownPositions.values().next().value!;
            if (
              image.elfPointerOverlay !== undefined ||
              unresolvedPointerMatcher(image, [expectedXor ^ possibleXor])(
                mapping.address + BigInt(unknownAt),
                image.stored.word(mapping.offset + unknownAt, 64),
              ) !== undefined
            )
              return null;
          } else return null;
        }
      }
      if (value === null || !expected.has(value)) {
        runStart = at + 8;
        lastPosition.clear();
        continue;
      }
      const previous = lastPosition.get(value);
      if (previous !== undefined && previous >= runStart)
        runStart = previous + 8;
      lastPosition.set(value, at);
      if (at - runStart === (expected.size - 1) * 8) {
        arrays.add(mapping.address + BigInt(runStart));
        if (arrays.size > maxModuleArrayCandidates)
          throw new Il2cppBinaryFormatFailure(
            "native-index-capacity",
            `module-array index exceeds ${maxModuleArrayCandidates} entries`,
            maxModuleArrayCandidates,
            "entries",
            IL2CPP_MODULE_ARRAY_CANDIDATES_LIMIT,
          );
      }
    }
  }
  if (arrays.size === 0) return null;
  const referenced =
    image.container.architecture === "arm64"
      ? yield* arm64PageReferences(image, arrays)
      : yield* ripRelativeReferences(image, arrays);
  return referenced.size === 1 ? [...referenced][0]! : null;
}

function* ripRelativeReferences(
  image: NativeImage,
  arrays: ReadonlySet<bigint>,
): Generator<void, Set<bigint>> {
  const referenced = new Set<bigint>();
  const bytes = image.stored.bytes;
  for (const mapping of image.container.executable_mappings ?? []) {
    const loaded =
      image.elfPointerOverlay?.hasWrites(mapping.address, mapping.size) ===
      true;
    if (!loaded && image.stored.little) {
      const startAt = Math.max(0, mapping.offset);
      const end = Math.min(mapping.offset + mapping.size, bytes.length) - 7;
      for (let at = startAt; at <= end; at++) {
        if ((at & 0xffff) === 0) yield;
        if ((bytes[at]! & 0xfb) !== 0x48) continue;
        const opcode = bytes[at + 1]!;
        if (opcode !== 0x8d && opcode !== 0x8b) continue;
        if ((bytes[at + 2]! & 0xc7) !== 0x05) continue;
        const next = mapping.address + BigInt(at - mapping.offset + 7);
        const target = next + BigInt(image.stored.i32(at + 3));
        if (arrays.has(target)) referenced.add(target);
      }
      continue;
    }
    const end = mapping.offset + mapping.size - 7;
    for (let at = mapping.offset; at <= end; at++) {
      if ((at & 0xffff) === 0) yield;
      const address = mapping.address + BigInt(at - mapping.offset);
      const prefix = loaded ? readUInt32(image, address) : image.stored.u32(at);
      if (typeof prefix !== "number") continue;
      const rex = prefix & 0xff;
      if ((rex & 0xfb) !== 0x48) continue;
      const opcode = (prefix >>> 8) & 0xff;
      if (opcode !== 0x8d && opcode !== 0x8b) continue;
      if (((prefix >>> 16) & 0xc7) !== 0x05) continue;
      const next = mapping.address + BigInt(at - mapping.offset + 7);
      const displacement = loaded
        ? readUInt32(image, address + 3n)
        : image.stored.u32(at + 3);
      if (typeof displacement !== "number") continue;
      const target = next + BigInt(displacement | 0);
      if (arrays.has(target)) referenced.add(target);
    }
  }
  return referenced;
}

function* arm64PageReferences(
  image: NativeImage,
  arrays: ReadonlySet<bigint>,
): Generator<void, Set<bigint>> {
  const referenced = new Set<bigint>();
  const bytes = image.stored.bytes;
  for (const mapping of image.container.executable_mappings ?? []) {
    const loaded =
      image.elfPointerOverlay?.hasWrites(mapping.address, mapping.size) ===
      true;
    const start = Number((4n - (mapping.address % 4n)) % 4n);
    if (!loaded && image.stored.little) {
      const baseOffset = mapping.offset;
      const limit = Math.min(
        mapping.size,
        Math.max(0, bytes.length - baseOffset),
      );
      for (let at = start; at + 8 <= limit; at += 4) {
        if ((at & 0xffff) < 4) yield;
        const offset = baseOffset + at;
        if ((bytes[offset + 3]! & 0x9f) !== 0x90) continue;
        if (bytes[offset + 7]! !== 0x91 || (bytes[offset + 6]! & 0xc0) !== 0)
          continue;
        const adrp = image.stored.u32(offset);
        const register = adrp & 0x1f;
        if (register === 31) continue;
        const add = image.stored.u32(offset + 4);
        if ((add & 0x1f) !== register || ((add >>> 5) & 0x1f) !== register)
          continue;
        const pages =
          (((((adrp >>> 5) & 0x7ffff) << 2) | ((adrp >>> 29) & 3)) << 11) >> 11;
        const pc = mapping.address + BigInt(at);
        const target =
          (pc & ~0xfffn) +
          (BigInt(pages) << 12n) +
          BigInt((add >>> 10) & 0xfff);
        if (arrays.has(target)) referenced.add(target);
      }
      continue;
    }
    for (let at = start; at + 8 <= mapping.size; at += 4) {
      if ((at & 0xffff) < 4) yield;
      const address = mapping.address + BigInt(at);
      const adrp = loaded
        ? readUInt32(image, address)
        : image.stored.u32(mapping.offset + at);
      if (typeof adrp !== "number") continue;
      if ((adrp & 0x9f000000) >>> 0 !== 0x90000000) continue;
      const add = loaded
        ? readUInt32(image, address + 4n)
        : image.stored.u32(mapping.offset + at + 4);
      if (typeof add !== "number") continue;
      if ((add & 0xffc00000) >>> 0 !== 0x91000000) continue;
      const register = adrp & 0x1f;
      if (register === 31) continue;
      if ((add & 0x1f) !== register || ((add >>> 5) & 0x1f) !== register)
        continue;
      const pages =
        (((((adrp >>> 5) & 0x7ffff) << 2) | ((adrp >>> 29) & 3)) << 11) >> 11;
      const pc = mapping.address + BigInt(at);
      const target =
        (pc & ~0xfffn) + (BigInt(pages) << 12n) + BigInt((add >>> 10) & 0xfff);
      if (arrays.has(target)) referenced.add(target);
    }
  }
  return referenced;
}

export function* findMetadataRegistration(
  image: NativeImage,
  typeDefinitions: number,
  requiredTypes: number,
): Generator<
  void,
  {
    readonly field: bigint | null;
    readonly count: number;
    readonly types: bigint;
  }
> {
  const matches: { field: bigint; count: number; types: bigint }[] = [];
  const matchedFields = new Set<bigint>();
  let countsMatched = false;
  const rawBytes = image.stored.bytes;
  const overlayForMapping = createFastRawOverlay(image, rawBytes);
  for (const mapping of image.container.mappings) {
    const start = Number((8n - (mapping.address % 8n)) % 8n);
    const fastRaw = overlayForMapping(mapping);
    for (let at = start; at + 112 <= mapping.size; at += 8) {
      if ((at & 0xffff) < 8) yield;
      if (fastRaw !== null && !fastRaw.hasWrite(at + 80, 20)) {
        const off = mapping.offset + at;
        if (
          readUint32At(rawBytes, off + 80, true) !== typeDefinitions ||
          readUint32At(rawBytes, off + 96, true) !== typeDefinitions
        )
          continue;
      }
      const address = mapping.address + BigInt(at);
      const fieldCount = readUInt32(image, address + 80n);
      if (fieldCount !== "unknown" && fieldCount !== typeDefinitions) continue;
      const sizeCount = readUInt32(image, address + 96n);
      if (sizeCount !== "unknown" && sizeCount !== typeDefinitions) continue;
      if (
        image.elfPointerOverlay !== undefined &&
        fieldCount === "unknown" &&
        sizeCount === "unknown" &&
        readSlot(image, address + 80n) === "imported" &&
        readSlot(image, address + 96n) === "imported"
      )
        continue;
      if (!hasPointerArrayCoverage(image, address, 16)) continue;
      if (fieldCount !== "unknown" && sizeCount !== "unknown")
        countsMatched = true;
      const count = readUInt32(image, address + 48n);
      const types = readSlot(image, address + 56n);
      const fieldOffsets = readSlot(image, address + 88n);
      const typeSizes = readSlot(image, address + 104n);
      if (
        count === null ||
        (typeof count === "number" && (count === 0 || count > 0x7fffffff)) ||
        types === null ||
        fieldOffsets === null ||
        typeSizes === null ||
        types === "imported" ||
        fieldOffsets === "imported" ||
        typeSizes === "imported" ||
        (typeof fieldOffsets === "bigint" &&
          !isMapped(image, fieldOffsets, 8)) ||
        (typeof typeSizes === "bigint" && !isMapped(image, typeSizes, 8)) ||
        (typeof types === "bigint" &&
          !isMapped(image, types, typeof count === "number" ? count * 8 : 8))
      )
        continue;
      if (
        fieldCount === "unknown" ||
        sizeCount === "unknown" ||
        count === "unknown" ||
        types === "unknown" ||
        fieldOffsets === "unknown" ||
        typeSizes === "unknown"
      )
        throw new Il2cppBinaryFormatFailure(
          "metadata-registration-not-found",
          "A possible MetadataRegistration has unresolved candidate fields",
        );
      const field = mapping.address + BigInt(at + 48);
      if (matchedFields.has(field)) continue;
      matchedFields.add(field);
      if (matches.length !== 0)
        throw new Il2cppBinaryFormatFailure(
          "metadata-registration-not-found",
          "multiple MetadataRegistration candidates match",
        );
      matches.push({
        field,
        count,
        types,
      });
    }
  }
  const architecture = image.container.architecture;
  let inferred = false;
  if (
    !countsMatched &&
    requiredTypes > 0 &&
    (architecture === "amd64" || architecture === "arm64")
  ) {
    inferred = true;
    const table = yield* findTypeTableByCode(
      image,
      typeDefinitions,
      requiredTypes,
    );
    if (table !== null) return { field: null, ...table };
  }
  if (matches.length !== 1)
    throw new Il2cppBinaryFormatFailure(
      "metadata-registration-not-found",
      countsMatched && matches.length === 0
        ? `a MetadataRegistration counts ${typeDefinitions} type definitions, but its type table, field offsets or type sizes are not mapped`
        : inferred
          ? `no MetadataRegistration counts ${typeDefinitions} type definitions, and no single code-loaded run of Il2CppType pointers covers every referenced type index`
          : `${matches.length} MetadataRegistration candidates count ${typeDefinitions} type definitions`,
    );
  return matches[0]!;
}

const isDefinedTypeKind = (kind: number) =>
  kind >= 1 && kind <= IL2CPP_TYPE_KIND_MAX && kind !== 0x17 && kind !== 0x1a;

function* findTypeTableByCode(
  image: NativeImage,
  typeDefinitions: number,
  requiredTypes: number,
): Generator<void, { readonly count: number; readonly types: bigint } | null> {
  const { container } = image;
  const spans = container.mappings
    .filter((mapping) => mapping.size > 0)
    .map((mapping) => ({
      start: mapping.address,
      end: mapping.address + BigInt(mapping.size),
    }))
    .sort((left, right) =>
      left.start < right.start ? -1 : left.start > right.start ? 1 : 0,
    );
  const reach: bigint[] = [];
  for (const [index, span] of spans.entries())
    reach.push(
      index === 0 || span.end > reach[index - 1]!
        ? span.end
        : reach[index - 1]!,
    );
  const maybeMapped = (address: bigint) => {
    let lowIndex = 0;
    let highIndex = spans.length - 1;
    let found = -1;
    while (lowIndex <= highIndex) {
      const middle = (lowIndex + highIndex) >> 1;
      if (spans[middle]!.start <= address) {
        found = middle;
        lowIndex = middle + 1;
      } else highIndex = middle - 1;
    }
    return found >= 0 && reach[found]! >= address + 12n;
  };
  const recordOffset = (address: bigint) => {
    if (!maybeMapped(address)) return -1;
    try {
      return image.fileMappings.offset(address, 12);
    } catch (cause) {
      if (cause instanceof BinaryFormatFailure) return -1;
      throw cause;
    }
  };
  const runs = new Map<bigint, number | null>();
  const recordState = (target: bigint): "type" | "other" | "unknown" => {
    if (target === 0n || (target & 7n) !== 0n) return "other";
    if (recordOffset(target) < 0) return "other";
    const attributes = readUInt32(image, target + 8n);
    if (attributes === "unknown") return "unknown";
    if (attributes === null) return "other";
    const kind = il2cppTypeKind(attributes);
    if (!isDefinedTypeKind(kind)) return "other";
    if (!isDefinitionTypeKind(kind)) return "type";
    const data = readSlot(image, target);
    if (data === "unknown") return "unknown";
    return typeof data === "bigint" && data < BigInt(typeDefinitions)
      ? "type"
      : "other";
  };
  const unresolved = (address: bigint) => {
    const slot = readSlot(image, address);
    return (
      slot === "unknown" ||
      (typeof slot === "bigint" && recordState(slot) === "unknown")
    );
  };
  const rawBytes = image.stored.bytes;
  const overlayForMapping = createFastRawOverlay(image, rawBytes);
  const firstStart = spans[0]?.start ?? 0n;
  const lastReach = reach.at(-1) ?? -1n;
  const has12ByteSpan = spans.length > 0 && lastReach >= firstStart + 12n;
  const bounded64 =
    has12ByteSpan &&
    firstStart >= 0n &&
    lastReach - 12n <= 0xffffffff_ffffffffn;
  const minSpanLo = bounded64 ? Number(firstStart & 0xffffffffn) : 0;
  const minSpanHi = bounded64 ? Number(firstStart >> 32n) : 0;
  const maxSpanRecordStart = bounded64 ? lastReach - 12n : 0n;
  const maxSpanLo = bounded64 ? Number(maxSpanRecordStart & 0xffffffffn) : 0;
  const maxSpanHi = bounded64 ? Number(maxSpanRecordStart >> 32n) : 0;
  const isPossibleTypePointer = (offset: number): boolean => {
    if (!has12ByteSpan || (rawBytes[offset]! & 7) !== 0) return false;
    const lo = readUint32At(rawBytes, offset, true);
    const hi = readUint32At(rawBytes, offset + 4, true);
    if (lo === 0 && hi === 0) return false;
    if (!bounded64) return true;
    if (hi < minSpanHi || hi > maxSpanHi) return false;
    if (hi === minSpanHi && lo < minSpanLo) return false;
    if (hi === maxSpanHi && lo > maxSpanLo) return false;
    return true;
  };
  for (const mapping of container.mappings) {
    const start = Number((8n - (mapping.address % 8n)) % 8n);
    const fastRaw = overlayForMapping(mapping);
    let runStart = -1;
    let startUnknown = false;
    let possibleLength = 0;
    let possibleUnknown = false;
    for (let at = start; at <= mapping.size; at += 8) {
      if ((at & 0xffff) < 8) yield;
      if (
        fastRaw !== null &&
        at + 8 <= mapping.size &&
        !fastRaw.hasWrite(at, 8) &&
        !isPossibleTypePointer(mapping.offset + at)
      ) {
        possibleLength = 0;
        possibleUnknown = false;
        if (runStart >= 0) {
          if ((at - runStart) / 8 >= requiredTypes) {
            runs.set(
              mapping.address + BigInt(runStart),
              startUnknown ? null : (at - runStart) / 8,
            );
            if (runs.size > 1) return null;
          }
          runStart = -1;
        }
        continue;
      }
      const address = mapping.address + BigInt(at);
      let endUnknown = at + 8 > mapping.size;
      if (!endUnknown) {
        const raw = image.stored.word(mapping.offset + at, 64);
        let state: "type" | "other" | "unknown";
        if (image.elfPointerOverlay === undefined) {
          if (
            image.machoPointerFixups?.hasUnresolvedLegacyBytes(address, 8) ===
            true
          )
            state = "unknown";
          else {
            const rawState = recordState(raw);
            if (rawState !== "type") state = rawState;
            else {
              const slot = readSlot(image, address);
              state =
                slot === raw
                  ? rawState
                  : typeof slot === "bigint"
                    ? recordState(slot)
                    : slot === "unknown"
                      ? "unknown"
                      : "other";
            }
          }
        } else {
          const slot = readSlot(image, address);
          state =
            typeof slot === "bigint"
              ? recordState(slot)
              : slot === "unknown"
                ? "unknown"
                : "other";
        }
        if (state === "other") {
          possibleLength = 0;
          possibleUnknown = false;
        } else {
          possibleLength += 1;
          possibleUnknown ||= state === "unknown";
          if (possibleUnknown && possibleLength >= requiredTypes) return null;
        }
        if (state === "type") {
          if (runStart < 0) {
            runStart = at;
            startUnknown = at === start || unresolved(address - 8n);
          }
          continue;
        }
        endUnknown = state === "unknown";
      }
      if (runStart >= 0 && (at - runStart) / 8 >= requiredTypes) {
        runs.set(
          mapping.address + BigInt(runStart),
          endUnknown || startUnknown ? null : (at - runStart) / 8,
        );
        if (runs.size > 1) return null;
      }
      runStart = -1;
    }
  }
  if (runs.size !== 1) return null;
  const [start, count] = [...runs][0]!;
  if (count === null) return null;
  const starts = new Set([start]);
  const referenced =
    container.architecture === "arm64"
      ? yield* arm64PageReferences(image, starts)
      : yield* ripRelativeReferences(image, starts);
  if (!referenced.has(start)) return null;
  return { count, types: start };
}
