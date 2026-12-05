import {
  DEFAULT_BUN_READER_LIMITS,
  type BunReaderLimits,
} from "../domain/artifactReaderLimits.js";
import type { BunStandaloneAdmission } from "./bun/BunStandaloneAdmission.js";
import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import type {
  BunStandaloneEntryMetadata,
  BunStandaloneMetadata,
} from "../domain/formatMetadata/packageAndGameMetadata.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  type ArtifactEntry,
  normalizeArtifactPath,
  ArtifactPathRegistry,
  artifactReaderLimitFailure,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";
import {
  bunFormatFailure,
  bunMetadataBytesLimit,
  probeBunStandaloneGraph,
  loadBunStandaloneGraph,
  type LocatedBunGraph,
} from "./bun/BunModuleGraphLayout.js";
import {
  decodeBunModuleGraph,
  type BunByteRange,
  type BunDecodedModule,
} from "./bun/BunModuleGraphMembers.js";

/**
 * Bun 1.4.3+ `HAS_LINKED_BYTECODE_PAYLOAD` (`1 << 13`, padding in Bun 1.3).
 * Every module's bytecode pointer then runs from its cache entry to the end
 * of one shared payload, so the pointers nest instead of partitioning it.
 */
const BUN_LINKED_BYTECODE_PAYLOAD = 1 << 13;

const REGIONS = [
  { field: "contents", region: "contents", suffix: "" },
  { field: "sourcemap", region: "sourcemap", suffix: ".bunmap" },
  { field: "bytecode", region: "bytecode", suffix: ".bytecode" },
  { field: "moduleInfo", region: "module-info", suffix: ".module-info" },
] as const;
type BunRegion = (typeof REGIONS)[number];
interface BunModuleDestination {
  readonly path: string;
  readonly sourcePath?: string;
  readonly limitations?: readonly string[];
}

/** One descriptor and bounded reads of an embedded Bun standalone module graph. */
export class BunStandaloneArtifactReader extends PositionalArtifactReader<
  BunStandaloneMetadata,
  ArtifactEntry
> {
  readonly format = "bun-standalone" as const;
  #admission: BunStandaloneAdmission | undefined;

  constructor(
    path: string,
    admitted?: StableRegularFileDescriptor | BunStandaloneAdmission,
    private readonly limits: BunReaderLimits = DEFAULT_BUN_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    const descriptor =
      admitted !== undefined && "kind" in admitted ? admitted.source : admitted;
    super(path, "Bun standalone", descriptor, { verifySelectedPath: true });
    if (admitted !== undefined && "kind" in admitted) {
      this.#admission = admitted;
    }
  }

  formatMetadata(): BunStandaloneMetadata | undefined {
    return this.snapshotMetadata((header) => ({ ...header }));
  }

  override async close(): Promise<void> {
    this.#admission = undefined;
    await super.close();
  }

  protected override noPhysicalRange(): ArtifactReaderFailure {
    return bunFormatFailure("member has no physical byte range");
  }

  protected override entryEndedEarly(
    entry: ArtifactEntry,
  ): ArtifactReaderFailure {
    return bunFormatFailure(`member ended early: ${entry.path}`);
  }

  protected async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<BunStandaloneMetadata, ArtifactEntry>> {
    const source = await this.verifyCarrier(signal);
    const probe =
      this.#admission?.probe ??
      (await probeBunStandaloneGraph(
        source.handle,
        source.initial.size,
        signal,
        this.limits,
      ));
    if (probe.status === "absent")
      throw bunFormatFailure("no Bun section or trailer");
    if (probe.failure !== undefined) throw probe.failure;
    if (probe.claim === undefined)
      throw bunFormatFailure("graph claim was not admitted");
    const located = await loadBunStandaloneGraph(
      source.handle,
      probe.claim,
      signal,
      this.limits,
    );
    if (located.status === "absent")
      throw bunFormatFailure("no Bun section or trailer");
    if (located.failure !== undefined) throw located.failure;
    if (located.graph === undefined)
      throw bunFormatFailure("graph data was not admitted");
    const decoded = await decodeBunModuleGraph(located.graph, this.limits);
    const entryModule = decoded.modules[decoded.entryPointId];
    const entryDestination =
      entryModule === undefined
        ? null
        : logicalModulePath(entryModule, this.limits.path_parts);
    const header: BunStandaloneMetadata = {
      kind: "bun-standalone",
      layout_revision: decoded.revision,
      carrier: located.graph.carrier,
      payload_offset: located.graph.payloadOffset,
      payload_length: located.graph.payloadLength,
      module_count: decoded.modules.length,
      entry_point_id: decoded.entryPointId,
      entry_point_source_name: entryModule?.nameText.text ?? null,
      entry_point_logical_path: entryDestination?.path ?? null,
      compile_exec_argv: decoded.compileExecArgv.text,
      compile_exec_argv_hex: decoded.compileExecArgv.hex,
      flags: decoded.flags,
    };
    let retainedBytes = jsonValueByteLength(
      header,
      this.limits.representation_bytes,
    );
    if (retainedBytes > this.limits.representation_bytes)
      throw bunMetadataBytesLimit(retainedBytes, this.limits);
    const entries = new Map<string, ArtifactEntry>();
    let declaredPlaintext = 0n;
    const expansionBudget = BigInt(
      this.expandedBytes ??
        artifactExpansionBudgetBytes(located.graph.payloadLength),
    );
    const linkedBytecode = linkedBytecodeRanges(decoded.modules, decoded.flags);
    const paths = new ArtifactPathRegistry({
      group: "bun",
      maxParts: this.limits.path_parts,
      maxNodes: this.limits.path_nodes,
    });
    for (const module of decoded.modules) {
      assertArtifactReadActive(signal);
      const destination =
        module.index === decoded.entryPointId && entryDestination !== null
          ? entryDestination
          : logicalModulePath(module, this.limits.path_parts);
      for (const region of REGIONS) {
        const linked =
          region.field === "bytecode"
            ? linkedBytecode?.get(module.index)
            : undefined;
        const range = linked?.range ?? module[region.field];
        if (range === null) continue;
        declaredPlaintext += BigInt(range.length);
        if (declaredPlaintext > expansionBudget)
          throw artifactReaderLimitFailure(
            "artifact_limits.expanded_bytes",
            Number(expansionBudget),
            "bytes",
            declaredPlaintext,
          );
        const entry = moduleEntry(
          located.graph,
          module,
          region,
          range,
          linked === undefined
            ? destination
            : {
                ...destination,
                limitations: [
                  ...(destination.limitations ?? []),
                  linked.limitation,
                ],
              },
        );
        paths.reservePath(entry.path);
        retainedBytes += jsonValueByteLength(
          entryMetadataJson(entry),
          Math.max(0, this.limits.representation_bytes - retainedBytes),
        );
        if (retainedBytes > this.limits.representation_bytes)
          throw bunMetadataBytesLimit(retainedBytes, this.limits);
        entries.set(entry.adapterKey, entry);
      }
    }
    this.#admission = undefined;
    return {
      entries: [...entries.values()],
      // Every present module region is listed; absent regions are not members.
      coverage: { status: "complete", limitations: [] },
      formatMetadata: header,
    };
  }
}

const moduleEntry = (
  graph: LocatedBunGraph,
  module: BunDecodedModule,
  { region, suffix }: BunRegion,
  range: BunDecodedModule["contents"],
  located: BunModuleDestination,
): ArtifactEntry => {
  const metadata: BunStandaloneEntryMetadata = {
    kind: "bun-standalone-entry",
    index: module.index,
    region,
    source_name: module.nameText.text,
    source_name_hex: module.nameText.hex,
    encoding: module.encoding,
    encoding_name: module.encodingName,
    loader: module.loader,
    loader_name: module.loaderName,
    module_format: module.moduleFormat,
    module_format_name: module.moduleFormatName,
    side: module.side,
    side_name: module.sideName,
    entry_point: module.index === graph.entryPointId,
    sourcemap_bytes: module.sourcemap?.length ?? 0,
    bytecode_bytes: module.bytecode?.length ?? 0,
    module_info_bytes: module.moduleInfo?.length ?? 0,
    bytecode_origin: module.bytecodeOrigin?.text ?? null,
    bytecode_origin_hex: module.bytecodeOrigin?.hex ?? null,
  };
  return {
    path: `${located.path}${suffix}`,
    ...(located.sourcePath === undefined
      ? {}
      : { sourcePath: located.sourcePath }),
    kind: "file",
    declaredSize: range.length,
    compressedSize: null,
    executable: false,
    encrypted: false,
    byteOffset: graph.payloadOffset + range.offset,
    declaredIntegrity: null,
    unpacked: false,
    limitations: [...(located.limitations ?? [])],
    adapterKey: `bun:${String(module.index)}:${region}`,
    formatMetadata: metadata,
  };
};

interface LinkedBytecodeRegion {
  readonly range: BunByteRange;
  readonly limitation: string;
}

/**
 * With a linked bytecode payload, end each module's bytecode where the next
 * module's cache entry starts, so the payload is charged and extracted once.
 * Bun's declared length stays in `bytecode_bytes`. Any other shape keeps the
 * declared ranges.
 */
const linkedBytecodeRanges = (
  modules: readonly BunDecodedModule[],
  flags: number,
): ReadonlyMap<number, LinkedBytecodeRegion> | null => {
  if ((flags & BUN_LINKED_BYTECODE_PAYLOAD) === 0) return null;
  const linked = modules.flatMap(({ index, bytecode }) =>
    bytecode === null ? [] : [{ index, bytecode }],
  );
  const first = linked[0]?.bytecode;
  if (first === undefined) return null;
  const payloadEnd = first.offset + first.length;
  if (
    linked.some(
      ({ bytecode }) => bytecode.offset + bytecode.length !== payloadEnd,
    )
  )
    return null;
  const starts = [...new Set(linked.map(({ bytecode }) => bytecode.offset))];
  starts.sort((left, right) => left - right);
  const ends = new Map(
    starts.map((start, index) => [start, starts[index + 1] ?? payloadEnd]),
  );
  return new Map(
    linked.map(({ index, bytecode }) => [
      index,
      {
        range: {
          offset: bytecode.offset,
          length: (ends.get(bytecode.offset) ?? payloadEnd) - bytecode.offset,
        },
        limitation: `Bun declares this bytecode to run to the end of its linked bytecode payload (${String(bytecode.length)} bytes). This region ends at the next module's cache entry; the entry refers to other bytes of that payload, so it is not decodable alone.`,
      },
    ]),
  );
};

/**
 * Bun virtual names keep a leading slash (`/$bunfs/...`). Strip one slash
 * when the remainder is a safe relative path, and keep the raw spelling on
 * `sourcePath`. Unsafe, drive, and invalid UTF-8 names fall back to
 * `bun-modules/<index>` so inventory can still retain the module.
 */
const logicalModulePath = (
  module: BunDecodedModule,
  maximumParts: number,
): BunModuleDestination => {
  const fallback =
    maximumParts === 1
      ? `bun-module-${String(module.index)}`
      : `bun-modules/${String(module.index)}`;
  const text = module.nameText.text;
  if (text === null || text.length === 0) return { path: fallback };
  const candidate = text.startsWith("/") ? text.slice(1) : text;
  // Preserve virtual source facts without admitting an unbounded logical path tree.
  let parts = 1;
  for (let index = 0; index < candidate.length; index++)
    if (candidate.charCodeAt(index) === 47 && ++parts > maximumParts)
      return {
        path: fallback,
        sourcePath: text,
        limitations: [
          `The virtual name exceeds artifact_limits.bun.path_parts (${String(maximumParts)} parts); an indexed path is used and the original name is retained.`,
        ],
      };

  try {
    return {
      path: normalizeArtifactPath(candidate),
      sourcePath: text,
    };
  } catch (cause: unknown) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return { path: fallback, sourcePath: text };
  }
};

const entryMetadataJson = (entry: ArtifactEntry): JsonValue =>
  entry.formatMetadata === undefined ? null : { ...entry.formatMetadata };
