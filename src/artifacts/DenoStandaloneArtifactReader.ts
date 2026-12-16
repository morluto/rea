import type { StableRegularFileDescriptor } from "../filesystem/RegularFile.js";
import { readFileHandleRange } from "../filesystem/readFileHandleRange.js";
import { artifactExpansionBudgetBytes } from "../domain/artifactExpansionBudget.js";
import { unaccountedBytes } from "../domain/unaccountedBytes.js";
import type {
  DenoStandaloneEntryMetadata,
  DenoStandaloneMetadata,
} from "../domain/formatMetadata/packageAndGameMetadata.js";
import type { JsonValue } from "../domain/jsonValue.js";
import {
  DEFAULT_DENO_READER_LIMITS,
  type DenoReaderLimits,
} from "../domain/artifactReaderLimits.js";
import { jsonValueByteLength } from "../domain/jsonValueByteLength.js";
import {
  assertArtifactReadActive,
  ArtifactReaderFailure,
  artifactReaderLimitFailure,
  type ArtifactEntry,
  ArtifactPathRegistry,
  normalizeArtifactPath,
  type ArtifactReaderTraversal,
} from "../resources/index.js";
import {
  PositionalArtifactReader,
  type PositionalArtifactEntries,
} from "./PositionalArtifactReader.js";
import type { DenoStandaloneAdmission } from "./deno/DenoStandaloneAdmission.js";
import {
  denoFormatFailure,
  denoMediaTypeName,
  parseDenoSection,
  type DenoByteRange,
  type DenoParsedSection,
  type DenoRemoteModule,
} from "./deno/DenoSectionLayout.js";
import { ArtifactEmbeddedFormatProbes } from "./ArtifactEmbeddedFormatProbes.js";
import {
  DENO_CHILD_SUFFIXES,
  DENO_PATH_LENGTH_LIMITATION,
  DENO_UNSAFE_PATH_LIMITATION,
  denoLogicalPathFits,
  denoPathPartsLimitation,
  denoVfsMemberExtents,
  type DenoVfsMember,
} from "./deno/DenoVirtualFs.js";
import { splitArtifactReaderAdmission } from "./ArtifactReaderAdmission.js";

const UNLISTED_VFS_LIMITATION =
  "The Deno compile virtual filesystem could not be listed, so its files are not inventoried.";
/**
 * Characters a Windows destination refuses in a file name, other than the
 * separator. All are ASCII, so each is one uppercase percent escape.
 */
const NON_PORTABLE_PATH_CHARACTERS = /[:\\*?"<>|\u0001-\u001f]/gu;
const percentEscape = (character: string): string =>
  `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;

interface RemoteDestination {
  readonly path: string;
  readonly sourcePath: string | null;
  readonly limitations: readonly string[];
}

/** One descriptor and bounded reads of an embedded Deno compile section. */
export class DenoStandaloneArtifactReader extends PositionalArtifactReader<
  DenoStandaloneMetadata,
  ArtifactEntry
> {
  readonly format = "deno-standalone" as const;
  #admission: DenoStandaloneAdmission | undefined;

  constructor(
    private readonly path: string,
    admitted?: StableRegularFileDescriptor | DenoStandaloneAdmission,
    private readonly limits: DenoReaderLimits = DEFAULT_DENO_READER_LIMITS,
    private readonly expandedBytes?: number,
  ) {
    const { source, format } = splitArtifactReaderAdmission(admitted);
    super(path, "Deno compile", source, { verifySelectedPath: true });
    this.#admission = format;
  }

  override formatMetadata(): DenoStandaloneMetadata | undefined {
    return this.snapshotMetadata((header) => ({ ...header }));
  }

  override async close(): Promise<void> {
    this.#admission = undefined;
    await super.close();
  }

  protected override noPhysicalRange(): ArtifactReaderFailure {
    return denoFormatFailure("member has no physical byte range");
  }

  protected override entryEndedEarly(
    entry: ArtifactEntry,
  ): ArtifactReaderFailure {
    return denoFormatFailure(`member ended early: ${entry.path}`);
  }

  protected async prepareEntries(
    signal?: AbortSignal,
  ): Promise<PositionalArtifactEntries<DenoStandaloneMetadata, ArtifactEntry>> {
    const source = await this.verifyCarrier(signal);
    const probe =
      this.#admission?.probe ??
      (await new ArtifactEmbeddedFormatProbes(
        this.path,
        source,
        signal,
      ).denoStandalone());
    if (probe.status === "absent")
      throw denoFormatFailure("no Deno compile section");
    if ("failure" in probe) throw probe.failure;
    const location = probe.location;
    const section = await parseDenoSection(
      location.length,
      async (offset, length) => {
        const bytes = await readFileHandleRange(
          source.handle,
          location.offset + offset,
          length,
          () => assertArtifactReadActive(signal),
        );
        assertArtifactReadActive(signal);
        return bytes;
      },
      signal,
      this.limits,
    );
    const header = sectionHeader(location, section);
    const retainedAllowance = this.limits.retained_bytes;
    let retainedBytes = jsonValueByteLength(
      header as JsonValue,
      retainedAllowance,
    );
    if (retainedBytes > retainedAllowance)
      throw denoRetainedLimit(retainedAllowance);
    let declaredPlaintext = 0n;
    const expansionBudget = BigInt(
      this.expandedBytes ?? artifactExpansionBudgetBytes(location.length),
    );
    const paths = new ArtifactPathRegistry({
      group: "deno",
      maxParts: this.limits.path_parts,
      maxNodes: this.limits.path_nodes,
    });
    const entries = new Map<string, ArtifactEntry>();
    const admit = (entry: ArtifactEntry): void => {
      if (entry.declaredSize !== null) {
        declaredPlaintext += BigInt(entry.declaredSize);
        if (declaredPlaintext > expansionBudget)
          throw artifactReaderLimitFailure(
            "artifact_limits.expanded_bytes",
            Number(expansionBudget),
            "bytes",
            // Entries after this one are not counted: a lower bound only.
          );
      }
      paths.reservePath(entry.path);
      retainedBytes += jsonValueByteLength(
        (entry.formatMetadata ?? null) as JsonValue,
        Math.max(0, retainedAllowance - retainedBytes),
      );
      if (retainedBytes > retainedAllowance)
        throw denoRetainedLimit(retainedAllowance);
      entries.set(entry.adapterKey, entry);
    };
    if (section.vfs.listing === "listed") {
      for (const member of section.vfs.members) {
        assertArtifactReadActive(signal);
        admit(vfsEntry(location.offset, section, member));
      }
    }
    const remotePlans = assignRemoteDestinations(
      section,
      paths,
      this.limits.path_parts,
    );
    for (const module of section.remoteModules.modules) {
      assertArtifactReadActive(signal);
      const destination = remotePlans.get(module.index);
      if (destination === undefined) continue;
      for (const entry of remoteEntries(
        location.offset,
        section,
        module,
        destination,
      ))
        admit(entry);
    }
    this.#admission = undefined;
    return {
      entries: [...entries.values()],
      coverage: denoSectionCoverage(location.offset, section),
      formatMetadata: header,
    };
  }
}

/**
 * Every remote-module body range becomes an entry region and the specifier,
 * redirect and header tables are parsed byte by byte, so the only section
 * bytes no entry or parsed structure accounts for are the declared npm
 * snapshot and the virtual filesystem bytes outside every member range.
 */
const denoSectionCoverage = (
  sectionOffset: number,
  section: DenoParsedSection,
): ArtifactReaderTraversal => {
  const limitations: string[] = [];
  if (section.vfs.listing === "unsupported")
    limitations.push(UNLISTED_VFS_LIMITATION);
  if (section.npmSnapshot.length > 0)
    limitations.push(
      `${String(section.npmSnapshot.length)} byte(s) of declared npm snapshot, starting at offset ${String(sectionOffset + section.npmSnapshot.sectionOffset)}, were not decoded and were not exposed as entries.`,
    );
  if (section.vfs.listing === "listed") {
    const vfs = section.vfsFileData;
    const unaccounted = unaccountedBytes(
      vfs.sectionOffset,
      vfs.sectionOffset + vfs.length,
      denoVfsMemberExtents(vfs.sectionOffset, section.vfs.members),
    );
    if (unaccounted.firstOffset !== null)
      limitations.push(
        `${String(unaccounted.bytes)} byte(s) in ${String(unaccounted.ranges)} range(s), the first at offset ${String(sectionOffset + unaccounted.firstOffset)}, lie outside every Deno virtual filesystem member and were not exposed as entries.`,
      );
  }
  return {
    status: limitations.length === 0 ? "complete" : "unknown",
    limitations,
  };
};

const sectionHeader = (
  location: {
    readonly carrier: DenoStandaloneMetadata["carrier"];
    readonly embedding: DenoStandaloneMetadata["embedding"];
    readonly offset: number;
    readonly length: number;
  },
  section: DenoParsedSection,
): DenoStandaloneMetadata => ({
  kind: "deno-standalone",
  carrier: location.carrier,
  embedding: location.embedding,
  section_offset: location.offset,
  section_length: location.length,
  entrypoint_key: section.metadata.entrypointKey,
  argv: section.metadata.argv === null ? null : [...section.metadata.argv],
  v8_flags:
    section.metadata.v8Flags === null ? null : [...section.metadata.v8Flags],
  permissions: section.metadata.permissions,
  unstable_config: section.metadata.unstableConfig,
  app_name: section.metadata.appName,
  self_extracting: section.metadata.selfExtracting,
  npm_snapshot_byte_length: section.npmSnapshot.length,
  env_var_count: section.metadata.envVarCount,
  env_vars:
    section.metadata.envVars === null
      ? null
      : section.metadata.envVars.map((item) => ({
          name: item.name,
          value: item.value,
          value_byte_length: item.valueByteLength,
        })),
  ca_data:
    section.metadata.caData === null ? null : [...section.metadata.caData],
  ca_data_byte_length: section.metadata.caDataByteLength,
  specifier_count: section.specifiers.count,
  specifier_byte_length: section.specifiers.byteLength,
  specifier_listing: section.specifiers.listing,
  redirect_count: section.redirects.count,
  redirect_byte_length: section.redirects.byteLength,
  redirect_listing: section.redirects.listing,
  remote_module_count: section.remoteModules.count,
  remote_module_byte_length: section.remoteModules.byteLength,
  remote_module_listing: section.remoteModules.listing,
  vfs_header_byte_length: section.vfsHeaderByteLength,
  vfs_file_data_byte_length: section.vfsFileData.length,
  vfs_listing: section.vfs.listing,
  vfs_case_sensitivity: section.metadata.vfsCaseSensitivity,
});

const vfsEntry = (
  sectionOffset: number,
  section: DenoParsedSection,
  member: DenoVfsMember,
): ArtifactEntry => {
  const metadata: DenoStandaloneEntryMetadata = {
    kind: "deno-standalone-entry",
    role: member.role,
    index: member.index,
    source_path: member.sourcePath,
    entry_point: isEntryPoint(
      member.role,
      member.sourcePath,
      section.metadata.entrypointKey,
    ),
    executable: member.executable,
    is_valid_utf8: member.isValidUtf8,
    symlink_dest_parts:
      member.symlinkDestParts === null ? null : [...member.symlinkDestParts],
    media_type: null,
    media_type_name: null,
  };
  const physical =
    member.offset === null || member.length === null
      ? null
      : {
          offset:
            sectionOffset + section.vfsFileData.sectionOffset + member.offset,
          length: member.length,
        };
  return storedEntry(
    member.path,
    member.sourcePath,
    member.limitations,
    physical,
    metadata,
  );
};

const REMOTE_CHILD_REGIONS = [
  ["transpiled", "remote-transpiled"],
  ["sourceMap", "remote-source-map"],
  ["cjsExportAnalysis", "remote-cjs-export-analysis"],
] as const;

/** Keep the stored regions and their reserved paths in the same order. */
const projectRemoteRegions = <T>(
  module: DenoRemoteModule,
  path: string,
  project: (
    role: DenoStandaloneEntryMetadata["role"],
    range: DenoByteRange,
    path: string,
  ) => T,
): T[] => {
  const rows = [project("remote-module", module.data, path)];
  for (const [field, role] of REMOTE_CHILD_REGIONS) {
    const range = module[field];
    if (range !== null)
      rows.push(project(role, range, `${path}${DENO_CHILD_SUFFIXES[field]}`));
  }
  return rows;
};

const remoteEntries = (
  sectionOffset: number,
  section: DenoParsedSection,
  module: DenoRemoteModule,
  destination: RemoteDestination,
): ArtifactEntry[] => {
  return projectRemoteRegions(module, destination.path, (role, range, path) => {
    const metadata: DenoStandaloneEntryMetadata = {
      kind: "deno-standalone-entry",
      role,
      index: module.index,
      source_path: destination.sourcePath,
      entry_point: isEntryPoint(
        role,
        destination.sourcePath,
        section.metadata.entrypointKey,
      ),
      executable: false,
      is_valid_utf8: module.isValidUtf8,
      symlink_dest_parts: null,
      media_type: module.mediaType,
      media_type_name: denoMediaTypeName(module.mediaType),
    };
    return storedEntry(
      path,
      destination.sourcePath,
      destination.limitations,
      { offset: sectionOffset + range.sectionOffset, length: range.length },
      metadata,
    );
  });
};

const storedEntry = (
  path: string,
  sourcePath: string | null,
  limitations: readonly string[],
  physical: { readonly offset: number; readonly length: number } | null,
  metadata: DenoStandaloneEntryMetadata,
): ArtifactEntry => ({
  path,
  ...(sourcePath === null ? {} : { sourcePath }),
  kind: metadata.role === "vfs-symlink" ? "symlink" : "file",
  declaredSize: physical?.length ?? null,
  compressedSize: null,
  executable: metadata.executable,
  encrypted: false,
  byteOffset: physical?.offset ?? null,
  declaredIntegrity: null,
  unpacked: false,
  limitations: [...limitations],
  adapterKey: `deno:${String(metadata.index)}:${metadata.role}`,
  formatMetadata: metadata,
});

const isEntryPoint = (
  role: DenoStandaloneEntryMetadata["role"],
  sourcePath: string | null,
  entrypointKey: string,
): boolean =>
  (role === "vfs-file" || role === "remote-module" || role === "vfs-symlink") &&
  sourcePath === entrypointKey;

const remoteUrlSuffix = (url: URL): string => {
  const identity = `${url.search}${url.hash}`;
  return identity.length === 0 ? "" : encodeURIComponent(identity);
};

const remoteDestination = (
  section: DenoParsedSection,
  module: DenoRemoteModule,
  maximumParts: number,
): RemoteDestination => {
  const fallback = `deno-remote/${String(module.index)}`;
  const text = section.specifierText.get(module.specifierId) ?? null;
  const indexedDestination = (limitation: string): RemoteDestination => ({
    path: fallback,
    sourcePath: text,
    limitations: [limitation],
  });
  if (text === null)
    return indexedDestination(
      "The remote specifier is not available as a logical path; an indexed path is used.",
    );
  let candidate = text;
  try {
    const url = new URL(text);
    const suffix = remoteUrlSuffix(url);
    if (url.protocol === "file:") {
      let pathname = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/u.test(pathname)) pathname = pathname.slice(1);
      candidate = `${pathname.replace(/^\/+/u, "")}${suffix}`;
    } else if (url.protocol === "http:" || url.protocol === "https:") {
      const path = url.pathname.replace(/^\/+/u, "");
      candidate = `deno-remote/${url.host}${path.length === 0 ? "" : `/${path}`}${suffix}`;
    }
  } catch {
    candidate = text.replace(/^\/+/u, "");
  }
  let parts = 1;
  for (let index = 0; index < candidate.length; index += 1)
    if (candidate.charCodeAt(index) === 47 && ++parts > maximumParts)
      return indexedDestination(denoPathPartsLimitation(maximumParts));
  let normalized: string;
  try {
    normalized = normalizeArtifactPath(candidate);
  } catch (cause) {
    if (!(cause instanceof ArtifactReaderFailure) || cause.reason !== "path")
      throw cause;
    return indexedDestination(DENO_UNSAFE_PATH_LIMITATION);
  }
  // A specifier is generated into a path, so its spelling can follow every
  // destination. The original stays in `sourcePath`. One hex case makes escapes
  // that a case-insensitive disk would merge equal, so the registry sees them.
  const portable = normalized
    .replace(NON_PORTABLE_PATH_CHARACTERS, percentEscape)
    .replace(/%[0-9a-f]{2}/giu, (escape) => escape.toUpperCase());
  if (
    !remoteConcretePaths(portable, module).every((path) =>
      denoLogicalPathFits(path),
    )
  )
    return indexedDestination(DENO_PATH_LENGTH_LIMITATION);
  return {
    path: portable,
    sourcePath: text,
    limitations: [],
  };
};

const SHARED_REMOTE_PATH_LIMITATION =
  "The remote specifier shares a logical path prefix with another embedded path; an indexed path is used and the original specifier is retained.";

const remoteConcretePaths = (
  path: string,
  module: DenoRemoteModule,
): readonly string[] =>
  projectRemoteRegions(module, path, (_role, _range, concrete) => concrete);

/**
 * Query strings stay in the logical path. A remote path that is equal to, or
 * a file/directory prefix of, another embedded path is indexed so extraction
 * can materialize every selected member. Occupancy is the path registry.
 */
const assignRemoteDestinations = (
  section: DenoParsedSection,
  paths: ArtifactPathRegistry,
  maximumParts: number,
): ReadonlyMap<number, RemoteDestination> => {
  const modules = section.remoteModules.modules;
  const assigned = new Map<number, RemoteDestination>();
  let salt = 0;
  const fits = (module: DenoRemoteModule, path: string): boolean =>
    remoteConcretePaths(path, module).every(
      (concrete) => !paths.conflicts(concrete),
    );
  const take = (module: DenoRemoteModule, path: string): void => {
    for (const concrete of remoteConcretePaths(path, module))
      paths.reservePath(concrete);
  };
  for (const module of modules) {
    const natural = remoteDestination(section, module, maximumParts);
    if (fits(module, natural.path)) {
      assigned.set(module.index, natural);
      take(module, natural.path);
      continue;
    }
    const fallback = (): string =>
      `${salt === 0 ? "deno-remote" : `deno-remote-${String(salt)}`}/${String(module.index)}`;
    let selected = fallback();
    // Distinct top-level namespaces cannot share a blocking ancestor. Each
    // rejection accounts for at least one occupied VFS or remote path, so the
    // finite registry bounds this search without an artificial retry ceiling.
    // Keep the salt across modules so rejected namespaces are visited once.
    while (!fits(module, selected)) {
      salt += 1;
      selected = fallback();
    }
    assigned.set(module.index, {
      path: selected,
      sourcePath: natural.sourcePath,
      limitations: natural.limitations.includes(SHARED_REMOTE_PATH_LIMITATION)
        ? natural.limitations
        : [...natural.limitations, SHARED_REMOTE_PATH_LIMITATION],
    });
    take(module, selected);
  }
  return assigned;
};

/**
 * `jsonValueByteLength` stops counting once its budget is exceeded, so the
 * counted size understates the requirement and is not reported as required.
 */
const denoRetainedLimit = (allowance: number): ArtifactReaderFailure =>
  artifactReaderLimitFailure(
    "artifact_limits.deno.retained_bytes",
    allowance,
    "bytes",
    undefined,
    "memory",
  );
