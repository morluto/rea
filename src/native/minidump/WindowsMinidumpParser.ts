import { setImmediate } from "node:timers/promises";
import {
  BinaryReader,
  safeUnsignedBinaryNumber,
} from "../../domain/binaryContainer.js";
import {
  decodeLimit,
  malformedInput,
  truncatedInput,
  unrecognizedInput,
  unsupportedInput,
} from "../../domain/parseFailure.js";
import {
  WINDOWS_MINIDUMP_AMD64_CONTEXT,
  WINDOWS_MINIDUMP_AMD64_CONTEXT_ARCHITECTURE,
  WINDOWS_MINIDUMP_AMD64_CONTEXT_FLAGS_OFFSET,
  WINDOWS_MINIDUMP_AMD64_CONTEXT_MIN_BYTES,
  WINDOWS_MINIDUMP_CONTEXT_ARCHITECTURE_MASK,
  WINDOWS_MINIDUMP_ARCHITECTURES,
  WINDOWS_MINIDUMP_INTERPRETED_STREAMS,
  type InspectWindowsMinidumpInput,
  type WindowsMinidump,
  type WindowsMinidumpRange,
} from "../../domain/native/windowsMinidump.js";
import {
  hasWindowsMinidumpSignature,
  WINDOWS_MINIDUMP_FORMAT as FORMAT,
  WINDOWS_MINIDUMP_HEADER_BYTES as HEADER_BYTES,
} from "../../domain/native/windowsMinidumpFormat.js";

const VERSION = 0xa793;
const DIRECTORY_ENTRY_BYTES = 12;
const THREAD_BYTES = 48;
const MODULE_BYTES = 108;
const MEMORY_BYTES = 16;
const EXCEPTION_BYTES = 168;
const SYSTEM_INFO_BYTES = 56;
const YIELD_EVERY = 1024;
const EXCEPTION_PARAMETER_SLOTS = 15;

const failure = (message: string): never => {
  throw malformedInput(FORMAT, message);
};
const hex = (value: bigint): string => `0x${value.toString(16)}`;

export const parseWindowsMinidump = async (
  bytes: Buffer,
  artifact: WindowsMinidump["artifact"],
  input: InspectWindowsMinidumpInput,
  signal?: AbortSignal,
): Promise<WindowsMinidump> => {
  signal?.throwIfAborted();
  const reader = new BinaryReader(bytes, true, FORMAT);
  const entryLimit = (required: number) =>
    decodeLimit(
      FORMAT,
      `Minidump inventory exceeds the ${String(input.max_entries)} entry budget.`,
      { name: "max_entries", maximum: input.max_entries, required },
    );
  let examined = 0;
  const reserveEntries = (entries: number): void => {
    if (entries > input.max_entries - examined)
      throw entryLimit(examined + entries);
    examined += entries;
  };
  const examine = async (entries: number): Promise<void> => {
    const before = examined;
    reserveEntries(entries);
    if (
      Math.floor(before / YIELD_EVERY) !== Math.floor(examined / YIELD_EVERY)
    ) {
      await setImmediate();
      signal?.throwIfAborted();
    }
  };
  const tick = async (index: number): Promise<void> => {
    if (index % YIELD_EVERY === YIELD_EVERY - 1) {
      await setImmediate();
      signal?.throwIfAborted();
    }
  };
  const require = (
    offset: number,
    length: number,
    what: string,
  ): WindowsMinidumpRange => {
    if (offset < 0 || length < 0)
      failure(`${what} has a negative offset or size.`);
    if (offset > bytes.length - length)
      throw truncatedInput(
        FORMAT,
        `${what} range 0x${offset.toString(16)}+0x${length.toString(16)} is truncated by the ${String(bytes.length)}-byte file.`,
        {
          offset,
          extent: {
            availableBytes: Math.max(0, bytes.length - offset),
            requiredBytes: length,
          },
        },
      );
    return { offset, bytes: length };
  };
  const location = (at: number, what: string): WindowsMinidumpRange => {
    require(at, 8, `${what} location descriptor`);
    return require(reader.u32(at + 4), reader.u32(at), what);
  };

  require(0, HEADER_BYTES, "Minidump header");
  if (!hasWindowsMinidumpSignature(bytes))
    throw unrecognizedInput(FORMAT, "Missing MDMP minidump signature.", {
      offset: 0,
    });
  const versionWord = reader.u32(4);
  if ((versionWord & 0xffff) !== VERSION)
    throw unsupportedInput(FORMAT, "Unsupported minidump header version.", {
      offset: 4,
      undecodedContent: true,
    });
  const streamCount = reader.u32(8);
  const directoryRva = reader.u32(12);
  const directory = require(directoryRva, streamCount *
    DIRECTORY_ENTRY_BYTES, "Stream directory");
  await examine(streamCount);
  const occupied: { range: WindowsMinidumpRange; what: string }[] = [
    { range: { offset: 0, bytes: HEADER_BYTES }, what: "header" },
    { range: directory, what: "stream directory" },
  ];

  const streams: WindowsMinidump["streams"] = [];
  const byType = new Map<number, WindowsMinidumpRange>();
  let unknownStreams = 0;
  for (let index = 0; index < streamCount; index++) {
    await tick(index);
    const at = directoryRva + index * DIRECTORY_ENTRY_BYTES;
    const type = reader.u32(at);
    const stream = location(at + 4, `Stream ${String(index)}`);
    const typeName =
      (WINDOWS_MINIDUMP_INTERPRETED_STREAMS as Record<number, string>)[type] ??
      null;
    if (typeName !== null) {
      if (byType.has(type))
        failure(
          `Duplicate ${typeName} makes the recorded inventory ambiguous.`,
        );
      byType.set(type, stream);
    }
    if (type !== 0 && stream.bytes > 0)
      occupied.push({ range: stream, what: `stream ${String(index)}` });
    const interpretation =
      type === 0 ? "unused" : typeName === null ? "unknown" : "interpreted";
    if (interpretation === "unknown") unknownStreams += 1;
    streams.push({
      index,
      type,
      type_name: typeName,
      entry_location: { offset: at, bytes: DIRECTORY_ENTRY_BYTES },
      location: stream,
      interpretation,
    });
  }
  rejectOverlaps(occupied);

  const system = byType.has(7) ? readSystem(reader, byType.get(7)!) : null;
  const amd64 = system?.processor_architecture === 9;
  const readContext = (
    at: number,
    what: string,
  ): WindowsMinidump["threads"][number]["context"] => {
    const ctx = location(at, what);
    if (
      !amd64 ||
      ctx.bytes < WINDOWS_MINIDUMP_AMD64_CONTEXT_MIN_BYTES ||
      (reader.u32(ctx.offset + WINDOWS_MINIDUMP_AMD64_CONTEXT_FLAGS_OFFSET) &
        WINDOWS_MINIDUMP_CONTEXT_ARCHITECTURE_MASK) !==
        WINDOWS_MINIDUMP_AMD64_CONTEXT_ARCHITECTURE
    )
      return { location: ctx, registers: null };
    reserveEntries(WINDOWS_MINIDUMP_AMD64_CONTEXT.length);
    return {
      location: ctx,
      registers: WINDOWS_MINIDUMP_AMD64_CONTEXT.map(
        ([name, offset, width]) => ({
          name,
          value: hex(
            width === 2
              ? BigInt(reader.u16(ctx.offset + offset))
              : reader.word(ctx.offset + offset, width === 8 ? 64 : 32),
          ),
          location: { offset: ctx.offset + offset, bytes: width },
        }),
      ),
    };
  };

  const memoryContents: { range: WindowsMinidumpRange; what: string }[] = [];
  const listEntries = async (
    type: number,
    entryBytes: number,
  ): Promise<number[]> => {
    const stream = byType.get(type);
    if (stream === undefined) return [];
    const name =
      WINDOWS_MINIDUMP_INTERPRETED_STREAMS[
        type as keyof typeof WINDOWS_MINIDUMP_INTERPRETED_STREAMS
      ];
    if (stream.bytes < 4) failure(`${name} is shorter than its count.`);
    const entries = reader.u32(stream.offset);
    const body = entries * entryBytes;
    const padding =
      stream.bytes === 4 + body ? 4 : stream.bytes === 8 + body ? 8 : null;
    if (padding === null)
      failure(
        `${name} declares ${String(entries)} entries but its ${String(stream.bytes)}-byte range is incomplete or carries unaccounted bytes.`,
      );
    await examine(entries);
    return Array.from(
      { length: entries },
      (_unused, index) => stream.offset + padding! + index * entryBytes,
    );
  };

  const threads: WindowsMinidump["threads"] = [];
  const separateStacks: SeparateStack[] = [];
  for (const [index, at] of (await listEntries(3, THREAD_BYTES)).entries()) {
    const startAddress = reader.word(at + 24, 64);
    const stackOffset = reader.u32(at + 36);
    const stack: SeparateStack["stack"] = {
      start_address: hex(startAddress),
      declared_bytes: reader.u32(at + 32),
      location: null,
    };
    if (stack.declared_bytes > 0 && stackOffset === 0)
      separateStacks.push({ stack, startAddress });
    else {
      stack.location = require(stackOffset, stack.declared_bytes, `Thread ${String(index)} stack memory`);
      memoryContents.push({
        range: stack.location,
        what: `thread ${String(index)} stack`,
      });
    }
    threads.push({
      index,
      entry_location: { offset: at, bytes: THREAD_BYTES },
      historical_thread_id: reader.u32(at),
      suspend_count: reader.u32(at + 4),
      priority_class: reader.u32(at + 8),
      priority: reader.u32(at + 12),
      teb: hex(reader.word(at + 16, 64)),
      stack,
      context: readContext(at + 40, `Thread ${String(index)} context`),
    });
    await tick(index);
  }

  const modules: WindowsMinidump["modules"] = [];
  let nameBytesTotal = 0;
  for (const [index, at] of (await listEntries(4, MODULE_BYTES)).entries()) {
    await tick(index);
    const nameRva = reader.u32(at + 20);
    require(nameRva, 4, `Module ${String(index)} name length`);
    const nameBytes = reader.u32(nameRva);
    if (nameBytes % 2 !== 0)
      failure(`Module ${String(index)} name has an invalid UTF-16 length.`);
    const name = require(nameRva +
      4, nameBytes, `Module ${String(index)} name`);
    nameBytesTotal += nameBytes;
    if (nameBytesTotal > input.max_name_bytes)
      throw decodeLimit(
        FORMAT,
        `Recorded module names exceed the ${String(input.max_name_bytes)}-byte decoding budget.`,
        {
          name: "max_name_bytes",
          maximum: input.max_name_bytes,
          required: nameBytesTotal,
        },
      );
    const raw = bytes.subarray(name.offset, name.offset + name.bytes);
    modules.push({
      index,
      entry_location: { offset: at, bytes: MODULE_BYTES },
      base_address: hex(reader.word(at, 64)),
      image_bytes: reader.u32(at + 8),
      checksum: reader.u32(at + 12),
      timestamp: reader.u32(at + 16),
      recorded_name: raw.toString("utf16le"),
      recorded_name_utf16le_hex: raw.toString("hex"),
      name_location: name,
      cv_record_location: location(
        at + 76,
        `Module ${String(index)} CV record`,
      ),
      misc_record_location: location(
        at + 84,
        `Module ${String(index)} misc record`,
      ),
    });
  }

  const memory: WindowsMinidump["memory"] = [];
  for (const [index, at] of (await listEntries(5, MEMORY_BYTES)).entries()) {
    await tick(index);
    const content = location(at + 8, "Memory list range");
    memoryContents.push({ range: content, what: "memory-list content" });
    memory.push({
      source: "memory-list",
      descriptor_location: { offset: at, bytes: MEMORY_BYTES },
      start_address: hex(reader.word(at, 64)),
      bytes: hex(BigInt(content.bytes)),
      location: content,
    });
  }
  const memory64 = byType.get(9);
  if (memory64 !== undefined) {
    if (memory64.bytes < 16)
      failure("Memory64ListStream is shorter than its header.");
    const entries = reader.word(memory64.offset, 64);
    if (BigInt(memory64.bytes) !== 16n + entries * 16n)
      failure("Memory64ListStream descriptor count does not match its range.");
    const entryCount = Number(entries);
    await examine(entryCount);
    let rva = reader.word(memory64.offset + 8, 64);
    for (let index = 0; index < entryCount; index++) {
      await tick(index);
      const at = memory64.offset + 16 + index * MEMORY_BYTES;
      const size = reader.word(at + 8, 64);
      const offset = safeUnsignedBinaryNumber(rva);
      const length = safeUnsignedBinaryNumber(size);
      if (offset === null || length === null)
        throw truncatedInput(
          FORMAT,
          `Memory64 range ${String(index)} is truncated or incomplete in the file.`,
          { offset: at },
        );
      const content = require(offset, length, `Memory64 payload ${String(index)}`);
      memoryContents.push({ range: content, what: "memory64 content" });
      memory.push({
        source: "memory64-list",
        descriptor_location: { offset: at, bytes: MEMORY_BYTES },
        start_address: hex(reader.word(at, 64)),
        bytes: hex(size),
        location: content,
      });
      rva += size;
    }
  }
  rejectOverlaps(memoryContents, true);
  const { unlocated, conflicting } = await locateSeparateStacks(
    separateStacks,
    memory,
    tick,
  );

  let exception: WindowsMinidump["exception"] = null;
  const exceptionStream = byType.get(6);
  if (exceptionStream !== undefined) {
    if (exceptionStream.bytes < EXCEPTION_BYTES)
      failure("ExceptionStream is incomplete.");
    const at = exceptionStream.offset;
    const declared = reader.u32(at + 32);
    if (declared > EXCEPTION_PARAMETER_SLOTS)
      failure(
        `ExceptionStream declares ${String(declared)} parameters; the record holds at most ${String(EXCEPTION_PARAMETER_SLOTS)}.`,
      );
    exception = {
      location: exceptionStream,
      historical_thread_id: reader.u32(at),
      code: reader.u32(at + 8),
      flags: reader.u32(at + 12),
      nested_record: hex(reader.word(at + 16, 64)),
      address: hex(reader.word(at + 24, 64)),
      declared_parameters: declared,
      parameters: Array.from({ length: declared }, (_u, i) =>
        hex(reader.word(at + 40 + i * 8, 64)),
      ),
      context: readContext(at + 160, "Exception context"),
    };
  }
  signal?.throwIfAborted();

  const limitations = [
    "Historical thread IDs and the exception thread ID are recorded metadata; they never select, attach to or describe a current process.",
    "Recorded module names are producer metadata; current file identity, symbols and CodeView/PDB matches are not resolved or downloaded.",
    "Only memory ranges described by MemoryList/Memory64List and thread stacks are present; all other address space is unknown, not absent.",
  ];
  if (system === null)
    limitations.push(
      "SystemInfoStream is absent; architecture and register layout are unknown.",
    );
  else if (!amd64)
    limitations.push(
      "Thread context bytes are located but registers are interpreted only for AMD64 dumps.",
    );
  if (unknownStreams > 0)
    limitations.push(
      `${String(unknownStreams)} stream(s) have uninterpreted types; their bytes are located but their meaning is unknown.`,
    );
  const locatedStacks = separateStacks.length - unlocated - conflicting;
  if (locatedStacks > 0)
    limitations.push(
      `${String(locatedStacks)} thread stack(s) record no file offset; their locations are derived from the recorded memory ranges that hold their addresses.`,
    );
  if (unlocated > 0)
    limitations.push(
      `${String(unlocated)} thread stack(s) record no file offset, and no single recorded memory range holds all of their bytes; their location is null.`,
    );
  if (conflicting > 0)
    limitations.push(
      `${String(conflicting)} thread stack(s) record no file offset, and the covering memory ranges disagree about their file location; their location is null.`,
    );
  if (exception === null)
    limitations.push(
      "ExceptionStream is absent; no exception facts are claimed.",
    );
  if (amd64)
    limitations.push(
      "The context must carry the AMD64 architecture marker before register values are reported. ContextFlags validity per register class is not interpreted.",
    );

  return {
    artifact,
    format: FORMAT,
    header: {
      location: { offset: 0, bytes: HEADER_BYTES },
      version: versionWord & 0xffff,
      implementation_version: versionWord >>> 16,
      stream_count: streamCount,
      directory_location: directory,
      checksum: reader.u32(16),
      timestamp: reader.u32(20),
      flags: hex(reader.word(24, 64)),
    },
    streams,
    system,
    threads,
    exception,
    modules,
    memory,
    coverage: {
      status: "complete",
      examined_entries: examined,
      unknown_streams: unknownStreams,
    },
    limitations,
  };
};

const readSystem = (
  reader: BinaryReader,
  stream: WindowsMinidumpRange,
): NonNullable<WindowsMinidump["system"]> => {
  if (stream.bytes < SYSTEM_INFO_BYTES)
    failure("SystemInfoStream is incomplete.");
  const at = stream.offset;
  const architecture = reader.u16(at);
  return {
    location: stream,
    processor_architecture: architecture,
    architecture:
      (
        WINDOWS_MINIDUMP_ARCHITECTURES as Record<
          number,
          { name: "x86" | "arm" | "amd64" | "arm64" }
        >
      )[architecture]?.name ?? null,
    processor_level: reader.u16(at + 2),
    processor_revision: reader.u16(at + 4),
    processors: reader.u8(at + 6),
    product_type: reader.u8(at + 7),
    major_version: reader.u32(at + 8),
    minor_version: reader.u32(at + 12),
    build_number: reader.u32(at + 16),
    platform_id: reader.u32(at + 20),
  };
};

interface SeparateStack {
  readonly stack: WindowsMinidump["threads"][number]["stack"] & {
    readonly declared_bytes: number;
  };
  readonly startAddress: bigint;
}

const locateSeparateStacks = async (
  stacks: readonly SeparateStack[],
  memory: WindowsMinidump["memory"],
  tick: (index: number) => Promise<void>,
): Promise<{ unlocated: number; conflicting: number }> => {
  if (stacks.length === 0) return { unlocated: 0, conflicting: 0 };
  const byAddress = (
    left: { readonly startAddress: bigint },
    right: { readonly startAddress: bigint },
  ): number =>
    left.startAddress < right.startAddress
      ? -1
      : left.startAddress > right.startAddress
        ? 1
        : 0;
  const ranges = memory
    .map(({ start_address, location }) => {
      const startAddress = BigInt(start_address);
      return {
        startAddress,
        endAddress: startAddress + BigInt(location.bytes),
        fileAddressDelta: BigInt(location.offset) - startAddress,
      };
    })
    .sort(byAddress);
  let furthest: (typeof ranges)[number] | undefined;
  let furthestOtherMapping: (typeof ranges)[number] | undefined;
  let next = 0;
  let unlocated = 0;
  let conflicting = 0;
  for (const [index, { stack, startAddress }] of stacks
    .toSorted(byAddress)
    .entries()) {
    await tick(index);
    for (; next < ranges.length; next++) {
      const range = ranges[next]!;
      if (range.startAddress > startAddress) break;
      await tick(next);
      if (furthest === undefined || range.endAddress > furthest.endAddress) {
        if (range.fileAddressDelta !== furthest?.fileAddressDelta)
          furthestOtherMapping = furthest;
        furthest = range;
      } else if (
        range.fileAddressDelta !== furthest.fileAddressDelta &&
        (furthestOtherMapping === undefined ||
          range.endAddress > furthestOtherMapping.endAddress)
      ) {
        furthestOtherMapping = range;
      }
    }
    const stackEnd = startAddress + BigInt(stack.declared_bytes);
    if (furthest === undefined || stackEnd > furthest.endAddress) {
      unlocated += 1;
    } else if (
      furthestOtherMapping !== undefined &&
      stackEnd <= furthestOtherMapping.endAddress
    ) {
      conflicting += 1;
    } else {
      stack.location = {
        offset: Number(startAddress + furthest.fileAddressDelta),
        bytes: stack.declared_bytes,
      };
    }
  }
  return { unlocated, conflicting };
};

const rejectOverlaps = (
  ranges: readonly { range: WindowsMinidumpRange; what: string }[],
  allowIdentical = false,
): void => {
  const sorted = ranges
    .filter(({ range }) => range.bytes > 0)
    .toSorted(
      (a, b) =>
        a.range.offset - b.range.offset || a.range.bytes - b.range.bytes,
    );
  let furthest = sorted[0];
  for (const current of sorted.slice(1)) {
    const previous = furthest!;
    const end = previous.range.offset + previous.range.bytes;
    const identical =
      previous.range.offset === current.range.offset &&
      previous.range.bytes === current.range.bytes;
    if (identical && allowIdentical) continue;
    if (current.range.offset < end)
      failure(
        `Overlapping ${previous.what} and ${current.what} ranges make the recorded layout ambiguous.`,
      );
    furthest = current;
  }
};
