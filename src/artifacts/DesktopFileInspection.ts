import { parseDotnetDepsJson } from "../domain/desktop/depsManifest.js";
import { isStrictUtf8 } from "../domain/strictUtf8.js";
import { hasDosMzMagic, observeMzWindowsHeader } from "../domain/dosMz.js";
import { hasElfMagic, BinaryReader } from "../domain/binaryContainer.js";
import { readPeCoffHeader } from "../domain/peCoffHeader.js";
import {
  hasGodotPckHeader,
  readGodotPckHeaderFacts,
} from "../domain/godotPckFormat.js";
import { observeEmbeddedGodotPck } from "./GodotPckLocation.js";
import { findUniffiExportConvention } from "./DesktopUniffiExports.js";
import type { FileHandle } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import type { DesktopFile, DesktopFact } from "../domain/desktopApplication.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import { jsonStringByteLength } from "../domain/jsonStringByteLength.js";
import { DESKTOP_PROBES_PER_FACT } from "../domain/desktopApplicationProjection.js";
import { observeIl2cppMetadataHeaderPrefix } from "../domain/il2cpp/il2cppMetadataHeaderPrefix.js";
import {
  parsePeRecordFacts,
  peRvaToFileOffset,
} from "../domain/binaryTarget.js";
import { readManagedMetadataLayout } from "../domain/managed/managedMetadataLayout.js";
import { readManagedCliHeaderPrefix } from "../domain/managed/managedCliHeaderPrefix.js";
import { readAssemblyReferenceName } from "../domain/managed/managedMetadataInventoryRows.js";
import {
  MANAGED_PE_CLI_FORMAT,
  ManagedReaderFailure,
  managedIssueTargetFailure,
} from "../domain/managed/managedReaderFailure.js";
import {
  ArtifactReaderFailure,
  abortIfNeeded,
  malformedArtifact,
  truncatedArtifact,
  artifactFormatFailure,
} from "../resources/index.js";
import { hasMachoMagic } from "../domain/apple/machoContainer.js";
import {
  hasUnityFsHeader,
  readUnityFsHeaderFacts,
  UNITYFS_HEADER_PREFIX_BYTES,
} from "../domain/unityfsFormat.js";
import { sha256Hex } from "../kernel/sha256Hex.js";

export interface DesktopReadBudget {
  bytes: number;
  readonly maximum: number;
  retainedBytes: number;
  readonly maximumRetainedBytes: number;
}

/**
 * A retained string's larger representation: two-byte heap code units, or its
 * escaped UTF-8 JSON (up to six bytes for a control character).
 */
export const retainedTextBytes = (text: string): number =>
  Math.max(2 * text.length, jsonStringByteLength(text));

/** One retained fact besides its value and probes: kind, offset and keys. */
export const RETAINED_FACT_BYTES = 512;
/** One retained read range: offset, length and SHA-256. */
const RETAINED_RANGE_BYTES = 256;
/** One next probe besides its local_path: IDs, operation and rationale. */
const RETAINED_PROBE_BYTES = 512;
/** IMAGE_COR20_HEADER's Resources directory offset. */
const CLI_RESOURCES_DIRECTORY_OFFSET = 24;
/** Charge the next probes that one fact can make repeat a row's local_path. */
export const retainedFactReferenceBytes = (localPath: string): number =>
  DESKTOP_PROBES_PER_FACT *
  (RETAINED_PROBE_BYTES + retainedTextBytes(localPath));

const retainedFactsLimit = () =>
  new ArtifactReaderFailure(
    "limit",
    "Directory facts reached the retained metadata budget",
    { boundary: "memory" },
  );

/** A resource refusal is separate from malformed format declarations. */
class DesktopProbeLimit extends ArtifactReaderFailure {
  constructor() {
    super("limit", "Directory probe byte budget exhausted", {
      boundary: "capacity",
    });
  }
}

/** Inspect and hash selected ranges on an already admitted descriptor. */
export const inspectDesktopFile = async (
  file: FileHandle,
  row: DesktopFile,
  budget: DesktopReadBudget,
  signal?: AbortSignal,
  unityManagedDirectory: string | null = null,
): Promise<void> => {
  const size = row.bytes;
  if (size === null)
    throw new ArtifactReaderFailure(
      "limit",
      "File extent exceeds exact host offsets",
      { boundary: "file-size" },
    );
  const read = async (offset: number, bytes: number): Promise<Buffer> => {
    abortIfNeeded(signal);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0 ||
      offset > size ||
      bytes > size - offset
    )
      throw truncatedArtifact(
        "file",
        "Declared byte range lies outside the file",
        Number.isSafeInteger(offset) && offset >= 0 ? { offset } : {},
      );
    if (bytes > budget.maximum - budget.bytes) throw new DesktopProbeLimit();
    // Reserve the retained range before reading its bytes.
    if (
      RETAINED_RANGE_BYTES >
      budget.maximumRetainedBytes - budget.retainedBytes
    )
      throw retainedFactsLimit();
    budget.retainedBytes += RETAINED_RANGE_BYTES;
    const result = Buffer.alloc(bytes);
    let consumed = 0;
    while (consumed < bytes) {
      abortIfNeeded(signal);
      const part = await file.read(
        result,
        consumed,
        bytes - consumed,
        offset + consumed,
      );
      budget.bytes += part.bytesRead;
      if (part.bytesRead === 0)
        throw new ArtifactReaderFailure(
          "integrity",
          "File ended before its observed extent",
          { integrityCheck: "read-coverage" },
        );
      consumed += part.bytesRead;
    }
    abortIfNeeded(signal);
    row.ranges.push({
      offset,
      bytes,
      sha256: sha256Hex(result),
    });
    return result;
  };
  const fact = (observation: DesktopFact) => {
    const remaining = budget.maximumRetainedBytes - budget.retainedBytes;
    const fixed =
      RETAINED_FACT_BYTES + retainedFactReferenceBytes(row.local_path);
    const reservation =
      fixed +
      jsonValueByteLength(observation.value, (remaining - fixed) / 12) * 12;
    if (reservation > remaining) throw retainedFactsLimit();
    budget.retainedBytes += reservation;
    row.facts.push(observation);
  };
  const prefix = await read(0, Math.min(size, 64));
  const metadataPrefix = observeIl2cppMetadataHeaderPrefix(prefix);
  if (metadataPrefix.kind === "il2cpp")
    fact({
      kind: "il2cpp-metadata-header",
      offset: 0,
      value: {
        magic: "0xfab11baf",
        raw_version: metadataPrefix.rawVersion,
      },
    });
  if (prefix.length >= 20 && hasGodotPckHeader(prefix))
    fact(pckHeaderFact(prefix, 0, "standalone"));
  if (hasUnityFsHeader(prefix)) {
    let unityfsHeader = readUnityFsHeaderFacts(prefix);
    const headerPrefixBytes = Math.min(size, UNITYFS_HEADER_PREFIX_BYTES);
    // The generic probe can end inside a version string or the fixed tail.
    // Continue only for UnityFS and charge the additional range to the same budget.
    if (unityfsHeader === undefined && prefix.length < headerPrefixBytes)
      unityfsHeader = readUnityFsHeaderFacts(
        Buffer.concat([
          prefix,
          await read(prefix.length, headerPrefixBytes - prefix.length),
        ]),
      );
    if (unityfsHeader !== undefined)
      fact({
        kind: "unityfs-header",
        offset: 0,
        value: {
          format_version: unityfsHeader.formatVersion,
          engine_version: unityfsHeader.engineVersion,
          flags: unityfsHeader.flags,
          declared_size:
            unityfsHeader.declaredSize <= BigInt(Number.MAX_SAFE_INTEGER)
              ? Number(unityfsHeader.declaredSize)
              : null,
        },
      });
  }
  if (
    prefix.length >= 16 &&
    prefix.toString("latin1", 0, 4) === "FORM" &&
    prefix.toString("latin1", 8, 12) === "GEN8"
  ) {
    const form = new BinaryReader(prefix, true, "gamemaker-form");
    const containerBytes = form.u32(4);
    const chunkBytes = form.u32(12);
    if (
      containerBytes >= 8 &&
      containerBytes <= size - 8 &&
      chunkBytes <= containerBytes - 8
    )
      fact({
        kind: "gamemaker-form-header",
        offset: 0,
        value: {
          container: "FORM",
          first_chunk: "GEN8",
        },
      });
  }
  if (
    prefix.length >= 16 &&
    prefix.toString("latin1", 0, 16) === "-==--==--==--==-"
  )
    fact({
      kind: "unreal-container-convention",
      offset: 0,
      value: { format: "IoStore TOC" },
    });
  const elf = hasElfMagic(prefix);
  const native = elf || (prefix.length >= 4 && hasMachoMagic(prefix));
  if (native)
    fact({
      kind: "native-image-header",
      offset: 0,
      value: {
        format: elf ? "elf" : "mach-o",
        signature: prefix.subarray(0, 4).toString("hex"),
      },
    });
  const observe = async (operation: () => Promise<void>) => {
    try {
      await operation();
    } catch (cause: unknown) {
      if (
        !(cause instanceof ArtifactReaderFailure) ||
        (cause.parseFailure === undefined && cause.reason !== "limit")
      )
        throw cause;
      if (!row.issues.includes(cause.message)) row.issues.push(cause.message);
    }
  };
  const mz = hasDosMzMagic(prefix);
  if (prefix.length === 64 && mz)
    await observe(() =>
      inspectPeFile(
        prefix,
        size,
        row,
        read,
        fact,
        unityManagedDirectory,
        signal,
      ),
    );
  if ((native || mz) && size >= 12)
    await observe(() => inspectPckTrailer(size, read, fact));
  if (row.path.toLowerCase().endsWith(".deps.json") && size > 0)
    await observe(() => inspectDepsJson(prefix, size, row, budget, read, fact));
};

const inspectDepsJson = async (
  prefix: Buffer,
  size: number,
  row: DesktopFile,
  budget: DesktopReadBudget,
  read: DesktopByteRead,
  fact: RecordDesktopFact,
): Promise<void> => {
  const factReservation =
    RETAINED_FACT_BYTES + retainedFactReferenceBytes(row.local_path);
  if (factReservation > budget.maximumRetainedBytes - budget.retainedBytes)
    throw new ArtifactReaderFailure(
      "limit",
      `.deps.json manifest fact reservation exceeds the retained metadata budget (${budget.maximumRetainedBytes} bytes retained allowance); inspect a narrower directory with fewer entries.`,
      { boundary: "memory" },
    );
  const full =
    size <= prefix.length
      ? prefix.subarray(0, size)
      : Buffer.concat([
          prefix,
          await read(prefix.length, size - prefix.length),
        ]);
  if (!isStrictUtf8(full)) {
    row.issues.push(
      "Invalid .deps.json UTF-8 encoding: file contains malformed byte sequences.",
    );
    return;
  }
  const availableRetained = Math.max(
    0,
    budget.maximumRetainedBytes - budget.retainedBytes - factReservation,
  );
  const parsed = parseDotnetDepsJson(full, availableRetained);
  if (!parsed.ok) {
    if (parsed.error.kind === "limit")
      throw new ArtifactReaderFailure("limit", parsed.error.message, {
        boundary: "memory",
      });
    row.issues.push(parsed.error.message);
    return;
  }
  if (
    budget.retainedBytes + parsed.value.diagnosticsBytes + factReservation >
    budget.maximumRetainedBytes
  )
    throw new ArtifactReaderFailure(
      "limit",
      `.deps.json manifest diagnostics exceed the retained metadata budget (${budget.maximumRetainedBytes} bytes retained allowance); inspect a narrower directory with fewer entries.`,
      { boundary: "memory" },
    );
  budget.retainedBytes += parsed.value.diagnosticsBytes;
  for (const diagnostic of parsed.value.diagnostics)
    row.issues.push(diagnostic);
  fact({
    kind: "dotnet-deps-manifest",
    offset: 0,
    value: {
      runtime_target: parsed.value.manifest.runtime_target,
      targets: parsed.value.manifest.targets as string[],
      assets: parsed.value.manifest.assets as {
        target: string;
        library: string;
        asset_path: string;
        file_name: string;
        asset_kind: "runtime" | "native" | "resource";
      }[],
    },
  });
};

type DesktopByteRead = (offset: number, bytes: number) => Promise<Buffer>;
type RecordDesktopFact = (observation: DesktopFact) => void;

const inspectPeFile = async (
  prefix: Buffer,
  size: number,
  row: DesktopFile,
  read: DesktopByteRead,
  fact: RecordDesktopFact,
  unityManagedDirectory: string | null,
  signal?: AbortSignal,
): Promise<void> => {
  const observed = observeMzWindowsHeader(prefix, size);
  if (observed.state === "candidate") {
    row.issues.push("MZ Windows new-header candidate is unresolved");
    return;
  }
  if (observed.state !== "signature-needed" && observed.state !== "declared")
    return;
  const peOffset = observed.offset;
  // The MZ pointer requests signature evidence, not a PE/COFF extent. Preserve
  // short NE/LE/LX signatures and let the COFF owner diagnose truncated PE.
  const coff = await read(peOffset, Math.min(24, size - peOffset));
  const confirmed = observeMzWindowsHeader(prefix, size, {
    offset: peOffset,
    bytes: coff,
  });
  if (confirmed.state === "candidate")
    row.issues.push("MZ Windows new-header candidate is unresolved");
  if (confirmed.state !== "declared" || confirmed.signature !== "PE") return;
  const header = readPeCoffHeader(coff.subarray(4));
  if (!header.ok) {
    row.issues.push(header.error.message);
    return;
  }
  const optionalSize = header.value.optionalHeaderSize;
  if (optionalSize > 4096)
    throw malformedArtifact(
      "pe",
      "PE optional header exceeds the supported format bound",
      { offset: peOffset + 24, field: "optional-header" },
    );
  const optional = await read(peOffset + 24, optionalSize);
  const parsed = parsePeRecordFacts(Buffer.concat([coff, optional]), undefined);
  if (!parsed.ok) {
    row.issues.push(parsed.error);
    return;
  }
  if (parsed.value.metadata.format !== "pe") return;
  fact({
    kind: "native-image-header",
    offset: peOffset,
    value: { format: "pe", machine: header.value.machine },
  });
  const sectionCount = header.value.sectionCount;
  let sectionTable: Buffer | undefined;
  const mapped = async (rva: number, bytes: number) =>
    peRvaToFileOffset(
      rva,
      (sectionTable ??= await read(
        peOffset + 24 + optionalSize,
        sectionCount * 40,
      )),
      sectionCount,
      parsed.value.optionalHeader.sizeOfHeaders,
      bytes,
    );
  if (!parsed.value.metadata.managed) {
    const exports = parsed.value.optionalHeader.dataDirectories[0];
    if (exports === undefined || exports.address === 0) return;
    const exportOffset = await mapped(exports.address, 40);
    if (exportOffset === undefined) return;
    const uniffi = await findUniffiExportConvention(
      read,
      size,
      row.path,
      async () => {
        await setImmediate();
        abortIfNeeded(signal);
      },
    );
    if (uniffi !== null)
      fact({
        kind: "uniffi-export-convention",
        offset: exportOffset,
        value: { namespace: uniffi.namespace },
      });
    return;
  }
  const cliDirectory = parsed.value.optionalHeader.dataDirectories[14];
  if (cliDirectory === undefined) return;
  const { address: cliRva, size: cliSize } = cliDirectory;
  fact({
    kind: "pe-cli-directory",
    offset: peOffset + 24 + cliDirectory.offset,
    value: { rva: cliRva, bytes: cliSize },
  });
  // The Resources directory follows the CLI header's first 24 bytes; it is
  // read on its own, so an image that backs only the header prefix still
  // records nothing more than before.
  const resourcesAt =
    cliSize >= 72
      ? await mapped(cliRva + CLI_RESOURCES_DIRECTORY_OFFSET, 8)
      : undefined;
  if (resourcesAt !== undefined) {
    const directory = new BinaryReader(
      await read(resourcesAt, 8),
      true,
      MANAGED_PE_CLI_FORMAT,
    );
    if (directory.u32(4) > 0)
      fact({
        kind: "pe-cli-resources",
        offset: resourcesAt,
        value: { rva: directory.u32(0), bytes: directory.u32(4) },
      });
  }
  if (unityManagedDirectory === null) return;
  const cliOffset = await mapped(cliRva, 16);
  if (cliOffset === undefined || cliSize < 72)
    throw malformedArtifact(
      MANAGED_PE_CLI_FORMAT,
      "CLI metadata directory cannot be mapped",
      { field: "cli-directory" },
    );
  const cli = readManagedCliHeaderPrefix(await read(cliOffset, 16));
  if (!cli.ok || cli.value.headerSize < 72)
    throw malformedArtifact(
      MANAGED_PE_CLI_FORMAT,
      "CLI header declares a truncated runtime header",
      { offset: cliOffset, field: "cli-header" },
    );
  const metadataBytes = cli.value.metadata.size;
  const metadataOffset = await mapped(cli.value.metadata.rva, metadataBytes);
  if (metadataOffset === undefined)
    throw malformedArtifact(
      MANAGED_PE_CLI_FORMAT,
      "CLI metadata range cannot be mapped",
      { field: "metadata-directory" },
    );
  const bytes = await read(metadataOffset, metadataBytes);
  try {
    const layout = readManagedMetadataLayout(bytes, 0, bytes.length);
    const refs = layout.table(35);
    for (let index = 1; index <= (refs?.rowCount ?? 0); index++) {
      // Yield between bounded batches so metadata names cannot monopolize MCP.
      if ((index - 1) % 256 === 0) {
        await setImmediate();
        abortIfNeeded(signal);
      }
      const reference = readAssemblyReferenceName(bytes, layout, index);
      if (
        reference.name !== "UnityEngine" &&
        !reference.name.startsWith("UnityEngine.")
      )
        continue;
      fact({
        kind: "unity-assembly-reference",
        offset: metadataOffset + reference.row_offset,
        value: {
          name: reference.name,
          token: reference.token,
          managed_directory: unityManagedDirectory,
        },
      });
      return;
    }
  } catch (cause: unknown) {
    if (!(cause instanceof ManagedReaderFailure)) throw cause;
    const failure = managedIssueTargetFailure(cause.issue);
    if (failure === undefined)
      throw new ArtifactReaderFailure("limit", cause.message, {
        cause,
        boundary: "memory",
      });
    throw artifactFormatFailure(failure, { cause });
  }
};

const pckHeaderFact = (
  bytes: Buffer,
  offset: number,
  placement: "standalone" | "embedded-trailer",
): DesktopFact => {
  const header = readGodotPckHeaderFacts(bytes);
  return {
    kind: "godot-pck-header",
    offset,
    value: {
      pack_version: header.formatVersion,
      engine_version: [
        header.engineMajor,
        header.engineMinor,
        header.enginePatch,
      ],
      placement,
    },
  };
};

const inspectPckTrailer = async (
  size: number,
  read: DesktopByteRead,
  fact: RecordDesktopFact,
): Promise<void> => {
  const observation = await observeEmbeddedGodotPck(size, 20, read);
  if (observation.state === "invalid-extent")
    throw malformedArtifact(
      "godot-pck",
      "Embedded PCK trailer declares an invalid pack extent",
      { field: "trailer" },
    );
  if (observation.state === "header-mismatch")
    throw malformedArtifact(
      "godot-pck",
      "Embedded PCK trailer does not locate a pack header",
      { field: "trailer" },
    );
  if (observation.state === "located")
    fact(
      pckHeaderFact(observation.header, observation.start, "embedded-trailer"),
    );
};
