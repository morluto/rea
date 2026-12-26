import { hexLiteral } from "../hexLiteral.js";
import { setImmediate as immediate } from "node:timers/promises";
import { CoverageAccumulator } from "../coverageAccumulator.js";
import { err, ok, type Result } from "../result.js";
import { dexDescriptorSchema } from "./dexTypes.js";
import type {
  AndroidJniLibraryFacts,
  AndroidJniLibraryFailure,
  AndroidJniTableEntry,
  AndroidJniTableSlot,
} from "./androidJniLibraryFacts.js";
import { parseElfExportsFromDirectorySteps } from "../native/nativeExportParser.js";
import type { ZstandardFramePause } from "../compression/zstandardExactFrame.js";
import {
  readElfDirectoryFromBuffer,
  readElfDirectoryFromBufferCooperative,
} from "../native/nativeSectionDirectory.js";
import { readElfImageFromDirectory } from "../native/elfImage.js";
import {
  hasElfMagic,
  BinaryFormatFailure,
  BinaryMappingFailure,
  BinaryResourceFailure,
  isBinaryStringReadLimit,
  createFileMappingIndex,
} from "../binaryContainer.js";
import {
  readElfPointerRelocationsSteps,
  ElfPointerRelocationFailure,
  type ElfPointerOverlay,
} from "../native/elfPointerRelocations.js";
import { zstandardFrameAllowanceCause } from "../compression/zstandardFrameAllowance.js";

const SYNTHETIC_ARTIFACT_SHA256 = "0".repeat(64);

const MAXIMUM_STRING_BYTES = 65_535;
const MAXIMUM_STRING_WORK = 64 * 1024 * 1024;
const MAXIMUM_RETAINED_BYTES = 16 * 1024 * 1024;
const MAXIMUM_SCAN_BYTES = 64 * 1024 * 1024;
const MAXIMUM_TABLE_ENTRIES = 65_536;
const OPERATION = "inspect_android_jni_bindings";
const hex = hexLiteral;

const decodeJniModifiedUtf8 = (bytes: Uint8Array): string | undefined => {
  const chunks: string[] = [];
  let units: number[] = [];
  for (let at = 0; at < bytes.length;) {
    const first = bytes[at++] ?? 0;
    let unit: number;
    if (first >= 1 && first <= 0x7f) unit = first;
    else if (first >= 0xc0 && first <= 0xdf) {
      const second = bytes[at++];
      if (second === undefined || (second & 0xc0) !== 0x80) return undefined;
      unit = ((first & 0x1f) << 6) | (second & 0x3f);
      if (unit < 0x80 && !(first === 0xc0 && second === 0x80)) return undefined;
    } else if (first >= 0xe0 && first <= 0xef) {
      const second = bytes[at++],
        third = bytes[at++];
      if (
        second === undefined ||
        third === undefined ||
        (second & 0xc0) !== 0x80 ||
        (third & 0xc0) !== 0x80
      )
        return undefined;
      unit = ((first & 0xf) << 12) | ((second & 0x3f) << 6) | (third & 0x3f);
      if (unit < 0x800) return undefined;
    } else return undefined;
    units.push(unit);
    if (units.length === 4096) {
      chunks.push(String.fromCharCode(...units));
      units = [];
    }
  }
  if (units.length !== 0) chunks.push(String.fromCharCode(...units));
  return chunks.join("");
};

const methodName = (name: string): boolean =>
  name !== "" && !/[.;[/<>\0]/u.test(name);
const FAST_JNI_PREFIX = "!";
const methodDescriptor = (descriptor: string): boolean => {
  if (
    !dexDescriptorSchema.safeParse(descriptor).success ||
    /[.\s\0]/u.test(descriptor)
  )
    return false;
  for (const match of descriptor.matchAll(/L([^;]+);/gu)) {
    const name = match[1];
    if (
      name === undefined ||
      name.includes("[") ||
      name.split("/").some((part) => part === "")
    )
      return false;
  }
  return true;
};

const isScanAllowance = (
  cause: unknown,
): cause is BinaryResourceFailure | ElfPointerRelocationFailure =>
  cause instanceof BinaryResourceFailure ||
  (cause instanceof ElfPointerRelocationFailure && cause.kind === "limit");

const markPartial = (
  status: AndroidJniLibraryFacts["coverage"]["exports_status"],
): AndroidJniLibraryFacts["coverage"]["exports_status"] =>
  status === "complete" ? "partial" : status;

export const inspectAndroidJniLibrary = async (
  bytes: Buffer,
  options: {
    readonly signal?: AbortSignal;
    readonly jnaSymbols?: ReadonlySet<string>;
    readonly pause?: ZstandardFramePause;
  } = {},
): Promise<Result<AndroidJniLibraryFacts, AndroidJniLibraryFailure>> => {
  const active = (): void => {
    if (options.signal?.aborted === true) throw options.signal;
  };
  const pause = async (): Promise<void> => {
    await immediate();
    active();
  };
  try {
    active();
    if (!hasElfMagic(bytes))
      return err({
        kind: "unsupported",
        message: "JNI library inspection requires an ELF image",
      });
    const directory =
      options.pause === undefined && options.signal === undefined
        ? readElfDirectoryFromBuffer(bytes, OPERATION)
        : await readElfDirectoryFromBufferCooperative(
            bytes,
            options.pause ?? pause,
            OPERATION,
          );
    active();
    const image = readElfImageFromDirectory(bytes, directory);
    const mappings = createFileMappingIndex(image.mappings, image.zero_fills);
    if (image.executable_mappings === undefined)
      return err({
        kind: "unsupported",
        message: "ELF executable PT_LOAD inventory is unavailable",
      });
    const executable = createFileMappingIndex(
      image.executable_mappings,
      image.zero_fills,
    );
    const unknowns = new Set<string>();
    let retained = 0,
      stringWork = 0;
    const retain = (amount: number): void => {
      retained += amount;
      if (retained > MAXIMUM_RETAINED_BYTES)
        throw new BinaryResourceFailure(
          "structure",
          MAXIMUM_RETAINED_BYTES,
          "JNI library facts exceed the 16 MiB retained representation allowance",
        );
    };
    const exportSteps = parseElfExportsFromDirectorySteps(
      bytes,
      {
        path: "[admitted immutable ELF bytes]",
        sha256: SYNTHETIC_ARTIFACT_SHA256,
        bytes: bytes.length,
      },
      directory,
    );
    await pause();
    let exportStep = exportSteps.next();
    while (!exportStep.done) {
      await pause();
      exportStep = exportSteps.next();
    }
    const rawExports = exportStep.value;
    const exportRows: AndroidJniLibraryFacts["exports"] = [];
    const exportsAcc = new CoverageAccumulator().recordComplete();
    if (rawExports.coverage.status === "unsupported") {
      exportsAcc.recordUnknown("Dynamic export inventory is unsupported");
    } else if (rawExports.coverage.status !== "complete") {
      exportsAcc.recordOmission("Dynamic export inventory is incomplete");
    }
    let exportsStatus: AndroidJniLibraryFacts["coverage"]["exports_status"] =
      exportsAcc.finalize().status;
    if (exportsStatus !== "complete")
      unknowns.add(
        rawExports.coverage.reason ?? "Dynamic export inventory is incomplete",
      );
    for (const [sourceIndex, row] of rawExports.exports.entries()) {
      if (
        row.name !== "JNI_OnLoad" &&
        !row.name.startsWith("Java_") &&
        options.jnaSymbols?.has(row.name) !== true
      )
        continue;
      if (row.type !== "function") {
        exportsStatus = markPartial(exportsStatus);
        unknowns.add(
          "Non-function or IFUNC exports with a JNI or JNA name are not direct implementation addresses",
        );
        continue;
      }
      if (
        row.version !== null &&
        row.version !== "unknown" &&
        row.version.hidden
      )
        continue;
      if (row.version === "unknown") {
        exportsStatus = markPartial(exportsStatus);
        unknowns.add(
          "Export version applicability is unknown; unresolved versions are not emitted as available bindings",
        );
        continue;
      }
      const address = BigInt(row.value);
      const code = directory.machine === 40 ? address & ~1n : address;
      let offset: number | null = null;
      try {
        offset = executable.offset(code, 1);
      } catch (cause) {
        if (
          cause instanceof BinaryMappingFailure &&
          cause.reason === "unmapped"
        ) {
          exportsStatus = markPartial(exportsStatus);
          unknowns.add(
            "Some JNI or JNA function exports are outside executable file-backed PT_LOAD ranges",
          );
          continue;
        } else throw cause;
      }
      retain(192 + row.name.length * 2);
      exportRows.push({
        source_index: sourceIndex,
        name: row.name,
        address: row.value,
        file_offset: offset,
      });
    }
    await immediate();
    active();
    let overlay: ElfPointerOverlay;
    try {
      const steps = readElfPointerRelocationsSteps(
        bytes,
        {
          bits: directory.bits,
          little: directory.little,
          machine: directory.machine,
          dynamicSegments: image.elf.dynamicSegments,
          mappings: image.mappings,
          zeroFills: image.zero_fills,
        },
        { unsupported: "record" },
      );
      let next = steps.next();
      while (!next.done) {
        await immediate();
        active();
        next = steps.next();
      }
      overlay = next.value;
    } catch (cause) {
      if (
        !isScanAllowance(cause) &&
        !(
          cause instanceof ElfPointerRelocationFailure &&
          cause.reason === "unsupported-container"
        )
      )
        throw cause;
      return ok({
        architecture: image.architecture,
        bits: directory.bits,
        byte_order: image.byte_order,
        exports: exportRows,
        jni_on_load: rawExports.exports.some(
          (row) => row.name === "JNI_OnLoad",
        ),
        tables: [],
        coverage: {
          status: "partial",
          exports_status: exportsStatus,
          tables_status: "unknown",
          relocations_status: "unknown",
          examined_sections: 0,
          examined_pointer_slots: 0,
        },
        unknowns: [
          ...unknowns,
          cause.message,
          "Runtime-built tables and obfuscated strings are not recovered; no loading or invocation is established",
        ],
      });
    }
    for (const issue of overlay.issues) unknowns.add(issue);
    if (overlay.unresolved.size !== 0)
      unknowns.add(
        `${overlay.unresolved.size} unresolved, conflicting or indirect relocation destinations have unknown values`,
      );
    const relocationAcc = new CoverageAccumulator().recordComplete();
    if (!overlay.pointer_coverage_known)
      relocationAcc.recordUnknown("Pointer coverage is unknown");
    if (overlay.unresolved.size !== 0)
      relocationAcc.recordOmission("Unresolved relocation destinations");
    const relocationStatus = relocationAcc.finalize().status;
    const tablesAcc = new CoverageAccumulator().recordComplete();
    if (!overlay.pointer_coverage_known)
      tablesAcc.recordUnknown("Pointer coverage is unknown");
    let tablesStatus: AndroidJniLibraryFacts["coverage"]["tables_status"] =
      tablesAcc.finalize().status;
    const tables: AndroidJniLibraryFacts["tables"] = [];
    const word = directory.bits / 8;
    const strings = new Map<bigint, string | null>();
    const stringAt = (address: bigint): string | undefined => {
      const cached = strings.get(address);
      if (cached !== undefined) return cached ?? undefined;
      let value: string | undefined;
      const remaining = MAXIMUM_STRING_WORK - stringWork;
      if (remaining <= 0)
        throw new BinaryResourceFailure(
          "search",
          MAXIMUM_STRING_WORK,
          "JNI string decoding exceeds the 64 MiB work allowance",
        );
      const allowance = Math.min(MAXIMUM_STRING_BYTES, remaining - 1);
      let scanned = false;
      try {
        if (mappings.tryOffset(address, 1) === undefined) {
          stringWork += 1;
        } else {
          scanned = true;
          const raw = mappings.readCString(bytes, address, allowance);
          stringWork += raw.length + 1;
          if (stringWork > MAXIMUM_STRING_WORK)
            throw new BinaryResourceFailure(
              "search",
              MAXIMUM_STRING_WORK,
              "JNI string decoding exceeds the 64 MiB work allowance",
            );
          if (overlay.hasWrites(address, raw.length + 1)) {
            tablesStatus = markPartial(tablesStatus);
            unknowns.add(
              "Some candidate strings overlap relocation writes; their text is not established by stored bytes",
            );
          } else value = decodeJniModifiedUtf8(raw);
        }
      } catch (cause) {
        if (cause instanceof BinaryMappingFailure) {
          if (cause.reason !== "unmapped") throw cause;
          stringWork += scanned ? allowance + 1 : 1;
        } else if (isBinaryStringReadLimit(cause)) {
          stringWork += allowance + 1;
          tablesStatus = markPartial(tablesStatus);
          unknowns.add(
            `Some JNI candidate strings exceeded the ${String(cause.failure.limit.maximum)}-byte NUL-termination read allowance; omitted entries remain unknown`,
          );
        } else if (cause instanceof BinaryFormatFailure) {
          stringWork += allowance + 1;
        } else throw cause;
      }
      if (strings.size >= MAXIMUM_TABLE_ENTRIES)
        throw new BinaryResourceFailure(
          "structure",
          MAXIMUM_RETAINED_BYTES,
          "JNI string lookup index exceeds its 65536-entry allowance",
        );
      retain(96 + (value?.length ?? 0) * 2);
      strings.set(address, value ?? null);
      return value;
    };
    let scannedBytes = 0,
      examinedSections = 0,
      examinedSlots = 0,
      entries = 0;
    try {
      if (overlay.pointer_coverage_known) {
        if (directory.sections.length === 0) {
          tablesStatus = "unknown";
          unknowns.add(
            "ELF section inventory is unavailable; writable-section table coverage is unknown",
          );
        }
        for (const section of directory.sections) {
          if ((section.flags & 3n) !== 3n || section.size === 0n) continue;
          active();
          if (
            section.compressed ||
            !section.file_backed ||
            section.type === 8
          ) {
            tablesStatus = markPartial(tablesStatus);
            unknowns.add(
              "Allocated writable sections without ordinary file bytes were not scanned; runtime-built tables remain unknown",
            );
            continue;
          }
          if (section.size > BigInt(MAXIMUM_SCAN_BYTES - scannedBytes))
            throw new BinaryResourceFailure(
              "search",
              MAXIMUM_SCAN_BYTES,
              "JNI writable-section scan exceeds the 64 MiB work allowance",
            );
          try {
            mappings.offset(section.address, Number(section.size));
          } catch (cause) {
            if (
              cause instanceof BinaryMappingFailure &&
              cause.reason === "unmapped"
            ) {
              tablesStatus = markPartial(tablesStatus);
              unknowns.add(
                "Some allocated writable section bytes are not file-backed in PT_LOAD; table coverage there is unknown",
              );
              continue;
            }
            throw cause;
          }
          scannedBytes += Number(section.size);
          examinedSections++;
          let table: AndroidJniLibraryFacts["tables"][number] | undefined;
          let previousEntry: bigint | undefined;
          const padding =
            (BigInt(word) - (section.address % BigInt(word))) % BigInt(word);
          for (
            let offset = padding;
            offset + BigInt(3 * word) <= section.size;
            offset += BigInt(word)
          ) {
            if (examinedSlots % 4096 === 0) {
              await immediate();
              active();
            }
            examinedSlots++;
            const address = section.address + offset;
            const fn = overlay.pointerAt(address + BigInt(2 * word));
            if (fn === undefined || fn.value === 0n) continue;
            const code = directory.machine === 40 ? fn.value & ~1n : fn.value;
            const codeOffset = executable.tryOffset(code, 1);
            if (codeOffset === undefined) continue;
            const name = overlay.pointerAt(address),
              signature = overlay.pointerAt(address + BigInt(word));
            if (
              name === undefined ||
              signature === undefined ||
              name.value === 0n ||
              signature.value === 0n
            )
              continue;
            const decodedName = stringAt(name.value);
            if (decodedName === undefined || !methodName(decodedName)) continue;
            const decodedSignature = stringAt(signature.value);
            if (decodedSignature === undefined) continue;
            const fastJni = decodedSignature.startsWith(FAST_JNI_PREFIX);
            const descriptor = fastJni
              ? decodedSignature.slice(FAST_JNI_PREFIX.length)
              : decodedSignature;
            if (!methodDescriptor(descriptor)) continue;
            if (++entries > MAXIMUM_TABLE_ENTRIES)
              throw new BinaryResourceFailure(
                "structure",
                MAXIMUM_RETAINED_BYTES,
                "JNI table inventory exceeds its 65536-entry allowance",
              );
            retain(1024 + 2 * (decodedName.length + descriptor.length));
            if (
              table === undefined ||
              previousEntry === undefined ||
              address !== previousEntry + BigInt(3 * word)
            ) {
              table = {
                section_index: section.index,
                section_name: section.name,
                table_address: hex(address),
                entries: [],
              };
              retain(256 + (section.name?.length ?? 0) * 2);
              tables.push(table);
            }
            const slots: AndroidJniTableSlot[] = [name, signature, fn].map(
              (pointer, index) => ({
                role:
                  index === 0 ? "name" : index === 1 ? "signature" : "function",
                address: hex(address + BigInt(index * word)),
                file_offset: mappings.offset(
                  address + BigInt(index * word),
                  word,
                ),
                value: hex(pointer.value),
                relocation: pointer.relocation,
              }),
            );
            const entry: AndroidJniTableEntry = {
              entry_index: table.entries.length,
              name: decodedName,
              descriptor,
              ...(fastJni ? { signature_prefix: FAST_JNI_PREFIX } : {}),
              function_address: hex(fn.value),
              code_address: hex(code),
              function_file_offset: codeOffset,
              slots,
            };
            table.entries.push(entry);
            previousEntry = address;
          }
        }
      }
    } catch (cause) {
      if (!isScanAllowance(cause)) throw cause;
      tablesStatus = markPartial(tablesStatus);
      unknowns.add(
        `${cause.message}; exports and the tables found before this limit are kept`,
      );
    }
    if (overlay.unresolved.size !== 0) tablesStatus = markPartial(tablesStatus);
    const onLoad = rawExports.exports.some((row) => row.name === "JNI_OnLoad");
    if (onLoad && tables.length === 0)
      unknowns.add(
        "JNI_OnLoad is exported but no static JNINativeMethod candidate was decoded",
      );
    unknowns.add(
      "Runtime-built tables and obfuscated strings are not recovered; no loading, registration or invocation is established",
    );
    active();
    return ok({
      architecture: image.architecture,
      bits: directory.bits,
      byte_order: image.byte_order,
      exports: exportRows,
      jni_on_load: onLoad,
      tables,
      coverage: {
        status: new CoverageAccumulator()
          .merge(exportsStatus)
          .merge(tablesStatus)
          .merge(relocationStatus)
          .finalizeKnown(),
        exports_status: exportsStatus,
        tables_status: tablesStatus,
        relocations_status: relocationStatus,
        examined_sections: examinedSections,
        examined_pointer_slots: examinedSlots,
      },
      unknowns: [...unknowns],
    });
  } catch (cause) {
    if (cause === options.signal)
      return err({
        kind: "cancelled",
        message: "JNI library inspection was cancelled",
      });
    const frameAllowance = zstandardFrameAllowanceCause(cause);
    if (frameAllowance !== undefined)
      return err({ kind: "capacity", message: frameAllowance.message });
    if (isScanAllowance(cause))
      return err({ kind: "capacity", message: cause.message });
    if (cause instanceof BinaryFormatFailure)
      return err({
        kind: cause.kind === "unsupported" ? "unsupported" : "malformed",
        message: cause.message,
      });
    if (cause instanceof ElfPointerRelocationFailure)
      return err({
        kind: cause.kind === "malformed" ? "malformed" : "unsupported",
        message: cause.message,
      });
    throw cause;
  }
};
