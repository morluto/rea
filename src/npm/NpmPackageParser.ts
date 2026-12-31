import type { PositionedReader } from "../filesystem/readFileHandleRange.js";
import {
  GzipTarStream,
  PlainTarStream,
  type TarByteStream,
} from "../artifacts/tar/TarByteStream.js";
import {
  tarWalkCoverageStatus,
  walkTar,
  type TarMember,
  type TarWalk,
} from "../artifacts/tar/TarWalk.js";
import { DEFAULT_TAR_READER_LIMITS } from "../domain/artifactReaderLimits.js";
import { Budget } from "../domain/budget.js";
import type { PrefixedByteSource } from "../domain/byteSource.js";
import { joinCoverageStatus } from "../domain/coverage.js";
import {
  npmBundledPackageLocation,
  npmExtractedNames,
  npmInstalledPath,
  npmInstallInput,
  type NpmInstallInput,
} from "../domain/npm/npmInstallPaths.js";
import {
  decodeNpmManifest,
  MAX_NPM_MANIFEST_JSON_VALUES,
  npmInstallScripts,
  readNpmManifestFacts,
} from "../domain/npm/npmManifest.js";
import {
  NPM_PACKAGE_FORMAT,
  type InspectNpmPackageInput,
  type NpmInstallScript,
  type NpmPackage,
} from "../domain/npm/npmPackage.js";
import {
  decodeLimit,
  unrecognizedInput,
  unsupportedInput,
} from "../domain/parseFailure.js";
import {
  hasGzipMagic,
  TAR_BLOCK_BYTES,
  tarHeaderDialect,
} from "../domain/tarFormat.js";
import { ArtifactReaderFailure } from "../resources/index.js";
import { NpmTarHeaderCheck } from "./NpmTarHeaderCheck.js";

export const NPM_PACKAGE_PREFIX_BYTES = TAR_BLOCK_BYTES;

const METADATA_BYTES_PER_ENTRY = 1024;

const quoted = (value: string): string => JSON.stringify(value);

export const NPM_PACKAGE_LIMITATIONS = {
  damaged:
    "The archive is damaged partway. npm can skip damaged tar headers and keep extracting, so entries after that point, including a later package.json, may be installed but are missing here.",
  noManifest:
    "No entry installs as package.json at the package root, so the package's own name, dependencies and install scripts are unknown.",
  unreadManifest: (
    name: string,
    reason: "too-many-values" | "not-a-json-object",
  ): string =>
    `${quoted(name)} ${
      reason === "too-many-values"
        ? `holds more than ${String(MAX_NPM_MANIFEST_JSON_VALUES)} JSON values`
        : "is not a JSON object"
    } and was not read, so the package's own name, dependencies and install scripts are unknown.`,
  replacedBytes: (name: string): string =>
    `${quoted(name)} is not valid UTF-8. Invalid bytes were replaced before it was read, as npm does.`,
  repeatedManifest: (count: number): string =>
    `${String(count)} entries install as package.json. npm keeps the last one in the archive, which is the one read here.`,
  repeatedPaths: (count: number): string =>
    `${String(count)} other file entries install over an earlier entry with the same path; npm keeps the last one.`,
  installInputVariants: (count: number, name: string, path: string): string =>
    `${String(count)} entries install as package.json or binding.gyp files only where different spellings name the same file, as with letter case on macOS and Windows; for example ${quoted(name)} as ${quoted(path)}. The report does not use them, so commands may be missing.`,
  refusedPaths: (count: number): string =>
    `${String(count)} file entries have no path because npm does not extract them: the stored name contains ".." or has nothing after its first directory.`,
  skippedIgnoreFiles: (count: number): string =>
    `${String(count)} .gitignore entries have no path because npm does not extract them after the .npmignore of the same directory.`,
  otherEntries: (count: number): string =>
    `${String(count)} link or special-file entries are not in contents; inspect_artifact lists them. npm does not extract links or special files.`,
  differentHeaders: (count: number): string =>
    `${String(count)} tar entries have headers that npm can read as a different name or size. npm may install a package.json or binding.gyp that this report does not show, so commands may be missing.`,
  unreadFields: (fields: readonly string[]): string =>
    `package.json field(s) ${fields.join(", ")} are missing or not in the form npm reads.`,
  unreadSpecs: (count: number): string =>
    `${String(count)} dependency value(s) in package.json are not text and were left out.`,
  devDependencies: (count: number): string =>
    `package.json also declares ${String(count)} devDependencies. npm does not install them with the package, so they are not listed.`,
  shrinkwrap:
    "npm-shrinkwrap.json is present and was not read. When npm installs this package from a registry, it can take dependency versions and download addresses from that file instead of package.json.",
  bundledScripts: (count: number): string =>
    `${String(count)} install script(s) belong to packages bundled under node_modules. npm runs them for packages that bundle_dependencies names and the bundled packages those need; which ones it reaches was not resolved.`,
  bundledSkipped: (count: number, budget: number): string =>
    `${String(count)} bundled package.json file(s) did not fit in the ${String(budget)}-byte max_manifest_bytes budget, so their install scripts are unknown. Raise max_manifest_bytes to read them.`,
  bundledUnreadable: (count: number): string =>
    `${String(count)} bundled package.json file(s) could not be read as JSON objects, so their install scripts are unknown.`,
} as const;

const BASE_LIMITATIONS = [
  "This workflow reads the package tarball without installing it, running its scripts, resolving dependencies or contacting a registry.",
  "install_scripts lists what the package's files ask npm to run. Dependencies that npm downloads can have install scripts of their own. npm settings can skip or block install scripts, and other package managers have their own rules.",
  "Registry metadata was not read. When npm installs from a registry, that metadata decides which dependencies it installs and whether it runs package.json install scripts, and it can differ from this file.",
] as const;

interface InstalledFile {
  readonly member: TarMember;
  readonly path: string;
}

interface InstallInputEntry extends NpmInstallInput {
  readonly member: TarMember;
  readonly path: string | null;
}

const unreadInstallInputs = (
  inputs: readonly InstallInputEntry[],
  installed: ReadonlyMap<string, InstalledFile>,
): InstalledFile[] => {
  const locations = new Map([["", ""]]);
  for (const { packageKey, path } of inputs) {
    const location =
      path === null ? undefined : npmBundledPackageLocation(path);
    if (location !== undefined) locations.set(packageKey, `${location}/`);
  }
  return inputs.flatMap(({ packageKey, file, member, path }) => {
    const location = locations.get(packageKey);
    if (location === undefined)
      return file === "package.json"
        ? [{ member, path: `${packageKey}/${file}` }]
        : [];
    const readPath = `${location}${file}`;
    const read = installed.get(readPath);
    const replaced =
      read !== undefined &&
      (file === "binding.gyp" || member.dataOffset < read.member.dataOffset);
    return path === readPath || replaced ? [] : [{ member, path: readPath }];
  });
};

const openTar = (
  source: PrefixedByteSource,
  input: InspectNpmPackageInput,
): TarByteStream => {
  const carrier: PositionedReader = {
    read: async (buffer, offset, length, position) => {
      const bytes = await source.readRange(position, length);
      return { bytesRead: bytes.copy(buffer, offset) };
    },
  };
  if (!hasGzipMagic(source.prefix))
    return new PlainTarStream(carrier, source.size);
  const inflation = new Budget(input.max_expanded_bytes);
  return new GzipTarStream(carrier, source.size, (bytes) =>
    inflation.charge(bytes, () =>
      decodeLimit(
        NPM_PACKAGE_FORMAT,
        `The tarball decompresses to more than ${String(input.max_expanded_bytes)} bytes.`,
        { name: "max_expanded_bytes", maximum: input.max_expanded_bytes },
      ),
    ),
  );
};

const listEntries = async (
  source: PrefixedByteSource,
  input: InspectNpmPackageInput,
  signal: AbortSignal | undefined,
): Promise<{ readonly walk: TarWalk; readonly differentHeaders: number }> => {
  const stream = openTar(source, input);
  const entries = new Budget(input.max_entries);
  const headers = new NpmTarHeaderCheck(() =>
    entries.charge(1, () =>
      decodeLimit(
        NPM_PACKAGE_FORMAT,
        `The tarball holds more than ${String(input.max_entries)} entries.`,
        {
          name: "max_entries",
          maximum: input.max_entries,
          lowerBound: input.max_entries + 1,
        },
      ),
    ),
  );
  try {
    const walk = await walkTar(
      stream,
      signal,
      {
        ...DEFAULT_TAR_READER_LIMITS,
        metadata_bytes: Math.max(
          DEFAULT_TAR_READER_LIMITS.metadata_bytes,
          input.max_entries * METADATA_BYTES_PER_ENTRY,
        ),
      },
      headers,
    );
    return { walk, differentHeaders: headers.differences };
  } catch (cause: unknown) {
    const limit =
      cause instanceof ArtifactReaderFailure ? cause.readerLimit : undefined;
    if (limit === undefined) throw cause;
    if (limit.parameter === "artifact_limits.tar.metadata_bytes")
      throw decodeLimit(
        NPM_PACKAGE_FORMAT,
        `Entry names need more memory than ${String(input.max_entries)} entries may use.`,
        { name: "max_entries", maximum: input.max_entries },
        { cause },
      );
    throw unsupportedInput(
      NPM_PACKAGE_FORMAT,
      `A tar extended header is larger than the ${String(limit.effective_value)}-byte allowance.`,
      { cause },
    );
  } finally {
    stream.close();
  }
};

export const parseNpmPackage = async (
  source: PrefixedByteSource,
  artifact: { path: string; sha256: string; bytes: number },
  input: InspectNpmPackageInput,
  signal?: AbortSignal,
): Promise<NpmPackage> => {
  if (
    !hasGzipMagic(source.prefix) &&
    tarHeaderDialect(source.prefix) === undefined
  )
    throw unrecognizedInput(
      NPM_PACKAGE_FORMAT,
      "Selected file is not a gzip-compressed or plain tar archive (npm package tarball).",
    );
  const { walk, differentHeaders } = await listEntries(source, input, signal);
  const limitations: string[] = [...BASE_LIMITATIONS, ...walk.limitations];

  const contents: NpmPackage["contents"] = [];
  const installed = new Map<string, InstalledFile>();
  let otherEntries = walk.omissions.length;
  let refusedPaths = 0;
  let skippedIgnoreFiles = 0;
  const extractedNameOf = npmExtractedNames();
  let repeatedPaths = 0;
  let manifestEntries = 0;
  const inputs: InstallInputEntry[] = [];
  for (const member of walk.members) {
    if (member.kind === "symlink") otherEntries += 1;
    if (member.kind !== "file") continue;
    const extractedName = extractedNameOf(member.sourcePath);
    const path =
      extractedName === null ? null : npmInstalledPath(extractedName);
    contents.push({ name: member.sourcePath, path, bytes: member.size });
    const installInput = npmInstallInput(member.sourcePath);
    if (installInput !== undefined)
      inputs.push({ ...installInput, member, path });
    if (extractedName === null) {
      skippedIgnoreFiles += 1;
      continue;
    }
    if (path === null) {
      refusedPaths += 1;
      continue;
    }
    if (path === "package.json") manifestEntries += 1;
    else if (installed.has(path)) repeatedPaths += 1;
    installed.set(path, { member, path });
  }

  const root = installed.get("package.json");
  if (root !== undefined && root.member.size > input.max_manifest_bytes)
    throw decodeLimit(
      NPM_PACKAGE_FORMAT,
      `${quoted(root.member.sourcePath)} is ${String(root.member.size)} bytes, above the ${String(input.max_manifest_bytes)}-byte budget.`,
      {
        name: "max_manifest_bytes",
        maximum: input.max_manifest_bytes,
        required: root.member.size,
      },
    );
  const manifestBudget = new Budget(input.max_manifest_bytes);
  manifestBudget.tryCharge(root?.member.size ?? 0);
  const selected: InstalledFile[] = root === undefined ? [] : [root];
  let bundledPackages = 0;
  for (const file of installed.values()) {
    if (npmBundledPackageLocation(file.path) === undefined) continue;
    bundledPackages += 1;
    if (manifestBudget.tryCharge(file.member.size)) selected.push(file);
  }
  const bundledSkipped =
    bundledPackages - (selected.length - (root === undefined ? 0 : 1));
  selected.sort((a, b) => a.member.dataOffset - b.member.dataOffset);

  let manifest: NpmPackage["manifest"] = null;
  const ownScripts: NpmInstallScript[] = [];
  const bundledScripts: NpmInstallScript[] = [];
  let bundledUnreadable = 0;
  if (selected.length > 0) {
    const stream = openTar(source, input);
    try {
      for (const { member, path } of selected) {
        await stream.skip(member.dataOffset - stream.position, signal);
        const decoding = decodeNpmManifest(
          await stream.read(member.size, signal),
        );
        const location = npmBundledPackageLocation(path);
        if (location !== undefined) {
          if (decoding.state === "unreadable") bundledUnreadable += 1;
          else
            bundledScripts.push(
              ...npmInstallScripts(
                decoding.record,
                location,
                installed.has(`${location}/binding.gyp`),
              ),
            );
          continue;
        }
        if (decoding.state === "unreadable") {
          limitations.push(
            NPM_PACKAGE_LIMITATIONS.unreadManifest(
              member.sourcePath,
              decoding.reason,
            ),
          );
          continue;
        }
        const facts = readNpmManifestFacts(decoding.record);
        manifest = {
          source: { name: member.sourcePath, bytes: member.size },
          name: facts.name,
          version: facts.version,
          bundle_dependencies: facts.bundleDependencies,
          dependencies: facts.dependencies,
        };
        ownScripts.push(
          ...npmInstallScripts(
            decoding.record,
            ".",
            installed.has("binding.gyp"),
          ),
        );
        if (decoding.replacedBytes)
          limitations.push(
            NPM_PACKAGE_LIMITATIONS.replacedBytes(member.sourcePath),
          );
        if (facts.unreadFields.length > 0)
          limitations.push(
            NPM_PACKAGE_LIMITATIONS.unreadFields(facts.unreadFields),
          );
        if (facts.unreadSpecs > 0)
          limitations.push(
            NPM_PACKAGE_LIMITATIONS.unreadSpecs(facts.unreadSpecs),
          );
        if (facts.devDependencies > 0)
          limitations.push(
            NPM_PACKAGE_LIMITATIONS.devDependencies(facts.devDependencies),
          );
      }
    } finally {
      stream.close();
    }
  }

  if (walk.endState === "malformed")
    limitations.push(NPM_PACKAGE_LIMITATIONS.damaged);
  if (root === undefined) limitations.push(NPM_PACKAGE_LIMITATIONS.noManifest);
  if (manifestEntries > 1)
    limitations.push(NPM_PACKAGE_LIMITATIONS.repeatedManifest(manifestEntries));
  const unreadVariants = unreadInstallInputs(inputs, installed);
  const [unreadVariant] = unreadVariants;
  if (unreadVariant !== undefined)
    limitations.push(
      NPM_PACKAGE_LIMITATIONS.installInputVariants(
        unreadVariants.length,
        unreadVariant.member.sourcePath,
        unreadVariant.path,
      ),
    );
  if (differentHeaders > 0)
    limitations.push(
      NPM_PACKAGE_LIMITATIONS.differentHeaders(differentHeaders),
    );
  if (repeatedPaths > 0)
    limitations.push(NPM_PACKAGE_LIMITATIONS.repeatedPaths(repeatedPaths));
  if (refusedPaths > 0)
    limitations.push(NPM_PACKAGE_LIMITATIONS.refusedPaths(refusedPaths));
  if (skippedIgnoreFiles > 0)
    limitations.push(
      NPM_PACKAGE_LIMITATIONS.skippedIgnoreFiles(skippedIgnoreFiles),
    );
  if (otherEntries > 0)
    limitations.push(NPM_PACKAGE_LIMITATIONS.otherEntries(otherEntries));
  if (installed.has("npm-shrinkwrap.json"))
    limitations.push(NPM_PACKAGE_LIMITATIONS.shrinkwrap);
  if (bundledScripts.length > 0)
    limitations.push(
      NPM_PACKAGE_LIMITATIONS.bundledScripts(bundledScripts.length),
    );
  if (bundledSkipped > 0)
    limitations.push(
      NPM_PACKAGE_LIMITATIONS.bundledSkipped(
        bundledSkipped,
        input.max_manifest_bytes,
      ),
    );
  if (bundledUnreadable > 0)
    limitations.push(
      NPM_PACKAGE_LIMITATIONS.bundledUnreadable(bundledUnreadable),
    );

  return {
    artifact: {
      path: artifact.path,
      sha256: artifact.sha256,
      bytes: artifact.bytes,
    },
    install_scripts: [...ownScripts, ...bundledScripts],
    manifest,
    contents,
    coverage: {
      status: joinCoverageStatus([
        tarWalkCoverageStatus(walk),
        manifest === null ||
        unreadVariant !== undefined ||
        differentHeaders > 0 ||
        bundledSkipped + bundledUnreadable > 0
          ? "partial"
          : "complete",
      ]),
      entries: contents.length,
      examined_manifest_bytes: manifestBudget.used,
      bundled_packages: bundledPackages,
      bundled_packages_read:
        bundledPackages - bundledSkipped - bundledUnreadable,
    },
    limitations,
  };
};
