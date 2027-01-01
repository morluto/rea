import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  aptListFileName,
  aptIndexSourceSuite,
  entryForTarget,
  isUbuntuProRepository,
  parseAptConfigShell,
  parseAptIndexTargets,
  parseDeb822Sources,
  parseOneLineSources,
  type AptIndexTarget,
  type AptSourceEntry,
  type AptSourceStanza,
} from "../domain/desktop/aptRepositories.js";
import type { AptRepository } from "../domain/desktop/desktopCapture.js";
import { DEFAULT_DPKG_STATUS_SOURCE } from "../domain/desktop/linuxPackages.js";
import { isStrictUtf8 } from "../domain/strictUtf8.js";
import {
  withGpgvKeyCheck,
  type HeldKey,
  type VerifiedKey,
} from "./GpgvKeyCheck.js";
import { hostFileKind, readHostFile } from "./HostFileRead.js";
import { queryUtf8Text, type QueryRunner } from "./HostQuery.js";

export interface AptLocations {
  readonly trustedParts: string;
  readonly trusted: string;
  readonly lists: string;
  readonly status?: string;
  readonly configuredArchitecture?: string;
}

export const APT_LOCATIONS: AptLocations = {
  trustedParts: "/etc/apt/trusted.gpg.d",
  trusted: "/etc/apt/trusted.gpg",
  lists: "/var/lib/apt/lists",
  status: DEFAULT_DPKG_STATUS_SOURCE,
};

export const resolveAptLocations = async (
  runQuery: QueryRunner,
  signal: AbortSignal | undefined,
  fallback: AptLocations = APT_LOCATIONS,
): Promise<AptLocations> => {
  const output = await queryUtf8Text(
    runQuery,
    "apt-config",
    [
      "shell",
      "LISTS",
      "Dir::State::Lists/d",
      "PARTS",
      "Dir::Etc::TrustedParts/d",
      "TRUSTED",
      "Dir::Etc::Trusted/f",
      "STATUS",
      "Dir::State::status/f",
      "ARCH",
      "APT::Architecture",
    ],
    signal,
  );
  const values = parseAptConfigShell(output.kind === "read" ? output.text : "");
  const architecture = values.get("ARCH");
  const value = (name: string) => {
    const found = values.get(name);
    return found?.startsWith("/") === true ? found : undefined;
  };
  return {
    lists: value("LISTS") ?? fallback.lists,
    trustedParts: value("PARTS") ?? fallback.trustedParts,
    trusted: value("TRUSTED") ?? fallback.trusted,
    status: value("STATUS") ?? fallback.status ?? DEFAULT_DPKG_STATUS_SOURCE,
    ...(architecture !== undefined &&
    /^[a-z0-9][a-z0-9_-]*$/u.test(architecture)
      ? { configuredArchitecture: architecture }
      : {}),
  };
};

export interface AptRepositoryHost {
  readonly runQuery: QueryRunner;
  readonly apt: AptLocations;
}

export interface AptRepositoryFacts {
  readonly repositories: readonly AptRepository[];
  readonly keys: ReadonlyMap<string, Buffer>;
  readonly indexTargets: ReadonlyMap<string, AptIndexTarget>;
  readonly limitations: readonly string[];
}

const FILE_MAX_BYTES = 1024 * 1024;
const MAX_CANDIDATE_KEYS = 64;
const UBUNTU_PRO =
  "not checked: it is an Ubuntu Pro (ESM) repository, which apt reaches only with the host's Ubuntu Pro credentials, and the computer has none";

const indexTargets = async (
  runQuery: QueryRunner,
  signal: AbortSignal | undefined,
  configuredArchitecture?: string,
): Promise<
  | {
      readonly entries: ReadonlyMap<string, AptIndexTarget>;
      readonly incomplete: boolean;
    }
  | undefined
> => {
  const query = await runQuery(
    "apt-get",
    ["indextargets", "Created-By: Packages"],
    signal,
    { preserveStdoutBytes: true },
  );
  if (typeof query !== "object" || query.exitCode !== 0) return undefined;
  const output = query.stdoutBuffer ?? query.stdout;
  const targets = new Map<string, AptIndexTarget>();
  for (const target of parseAptIndexTargets(output, configuredArchitecture))
    if (!targets.has(target.description))
      targets.set(target.description, target);
  return {
    entries: targets,
    incomplete: typeof output !== "string" && !isStrictUtf8(output),
  };
};

const sourcesFiles = (signal: AbortSignal | undefined) => {
  const parsed = new Map<string, readonly AptSourceStanza[]>();
  const unreadable: string[] = [];
  const incomplete: string[] = [];
  const read = async (file: string): Promise<readonly AptSourceStanza[]> => {
    const cached = parsed.get(file);
    if (cached !== undefined) return cached;
    const bytes = await readHostFile(file, FILE_MAX_BYTES, signal);
    if (bytes === "unreadable") unreadable.push(file);
    if (typeof bytes !== "string" && !isStrictUtf8(bytes))
      incomplete.push(file);
    const stanzas =
      typeof bytes === "string"
        ? []
        : (file.endsWith(".sources")
            ? parseDeb822Sources
            : parseOneLineSources)(bytes, file);
    parsed.set(file, stanzas);
    return stanzas;
  };
  return { read, unreadable, incomplete };
};

const fileNames = async (directory: string): Promise<readonly string[]> =>
  (await readdir(directory).catch(() => [] as string[])).sort();

const candidateKeys = async (
  entry: AptSourceEntry,
  apt: AptLocations,
): Promise<readonly string[]> => {
  if (entry.signedBy.length > 0) return entry.signedBy;
  return [
    ...(await fileNames(apt.trustedParts))
      .filter((name) => name.endsWith(".gpg") || name.endsWith(".asc"))
      .map((name) => join(apt.trustedParts, name)),
    apt.trusted,
  ];
};

const signedRelease = async (
  target: AptIndexTarget,
): Promise<readonly string[] | null | undefined> => {
  const prefix = join(
    dirname(target.filename),
    aptListFileName(target.baseUri),
  );
  const inRelease = await hostFileKind(`${prefix}InRelease`);
  if (inRelease) return [`${prefix}InRelease`];
  const noSignedRelease = (): null | undefined =>
    inRelease === false ? undefined : null;
  const signed = await hostFileKind(`${prefix}Release.gpg`);
  if (!signed && signed !== null) return noSignedRelease();
  const release = await hostFileKind(`${prefix}Release`);
  if (release === false) return noSignedRelease();
  if (signed === null || release === null) return null;
  return [`${prefix}Release.gpg`, `${prefix}Release`];
};

type KeyCandidates = readonly string[] | HeldKey;

interface RepositoryContext {
  readonly apt: AptLocations;
  readonly targets: Awaited<ReturnType<typeof indexTargets>>;
  readonly sources: (file: string) => Promise<readonly AptSourceStanza[]>;
  readonly verify: (
    candidates: KeyCandidates,
    release: readonly string[],
  ) => Promise<VerifiedKey | { readonly reason: string }>;
}

const keyCheck = async (
  target: AptIndexTarget | undefined,
  entry: AptSourceEntry | undefined,
  context: RepositoryContext,
): Promise<
  | { readonly reason: string }
  | {
      readonly release: readonly string[];
      readonly candidates: KeyCandidates;
    }
> => {
  if (target === undefined)
    return {
      reason:
        context.targets === undefined
          ? "apt-get indextargets did not list apt's indexes"
          : context.targets.incomplete
            ? "apt-get indextargets contained unreadable UTF-8 and did not establish an index for this source"
            : "apt-get indextargets lists no index with this source",
    };
  if (entry === undefined)
    return {
      reason: `no sources entry at ${target.sourcesFile}:${String(target.position)} configures it`,
    };
  const selectors = entry.signedBy.filter((value) => !value.startsWith("/"));
  if (selectors.length > 0)
    return {
      reason: `Signed-By selectors ${selectors.map((value) => JSON.stringify(value)).join(", ")} are not supported; REA cannot verify this repository's fingerprint restrictions, so no signing key is retained`,
    };
  const release = await signedRelease(target);
  if (release === null)
    return {
      reason: `apt's release files for it in ${dirname(target.filename)} could not be checked`,
    };
  if (release === undefined)
    return {
      reason: `apt holds no signed release file for it in ${dirname(target.filename)}`,
    };
  if (entry.inlineKey !== null)
    return {
      release,
      candidates: { path: entry.file, bytes: Buffer.from(entry.inlineKey) },
    };
  const candidates = await candidateKeys(entry, context.apt);
  return candidates.length > MAX_CANDIDATE_KEYS
    ? { reason: `more than ${String(MAX_CANDIDATE_KEYS)} candidate keys` }
    : { release, candidates };
};

const repositoryBase = (
  source: string,
  target: AptIndexTarget | undefined,
  entry: AptSourceEntry | undefined,
): Omit<AptRepository, "signing_key" | "signing_key_reason"> => ({
  source,
  sources_file: entry?.file ?? null,
  uri:
    target?.repoUriCredentialsRemoved === true && entry?.credentials !== true
      ? null
      : (entry?.uri ?? null),
  ...(target === undefined ? {} : { repo_uri: target.repoUri }),
  uri_credentials_removed:
    entry?.credentials === true || target?.repoUriCredentialsRemoved === true,
  suite: entry?.suite ?? null,
  ...(target === undefined ||
  entry === undefined ||
  entry.suite === aptIndexSourceSuite(target)
    ? {}
    : { repo_suite: aptIndexSourceSuite(target) }),
  components: [...(entry?.components ?? [])],
  ...(entry?.repoComponents === undefined
    ? {}
    : { repo_components: [...entry.repoComponents] }),
  architectures: [...(entry?.architectures ?? [])],
  release: target?.suite ?? target?.codename ?? null,
});

const repositoryFacts = async (
  vendor: { readonly source: string; readonly origin: string | null },
  context: RepositoryContext,
): Promise<{ repository: AptRepository; key: VerifiedKey | undefined }> => {
  const target = context.targets?.entries.get(vendor.source);
  const entry =
    target === undefined
      ? undefined
      : entryForTarget(target, await context.sources(target.sourcesFile));
  const base = repositoryBase(vendor.source, target, entry);
  const unverified = (reason: string) => ({
    repository: { ...base, signing_key: null, signing_key_reason: reason },
    key: undefined,
  });
  const origin = vendor.origin ?? target?.origin ?? null;
  if (isUbuntuProRepository(origin, base.repo_uri ?? base.uri))
    return unverified(UBUNTU_PRO);
  const check = await keyCheck(target, entry, context);
  if ("reason" in check) return unverified(check.reason);
  const verified = await context.verify(check.candidates, check.release);
  if ("reason" in verified) return unverified(verified.reason);
  const { path, sha256, format, fingerprint } = verified;
  return {
    repository: { ...base, signing_key: { path, sha256, format, fingerprint } },
    key: verified,
  };
};

export const inspectAptRepositories = async (
  installed: {
    readonly sources: readonly string[];
    readonly origins: readonly (string | null)[] | undefined;
  },
  host: AptRepositoryHost,
  signal: AbortSignal | undefined,
): Promise<AptRepositoryFacts> => {
  const vendor = installed.sources.flatMap((source, index) => {
    const origin = installed.origins?.[index] ?? null;
    return origin === "Ubuntu" ? [] : [{ source, origin }];
  });
  if (vendor.length === 0)
    return {
      repositories: [],
      keys: new Map(),
      indexTargets: new Map(),
      limitations: [],
    };
  const targets = await indexTargets(
    host.runQuery,
    signal,
    host.apt.configuredArchitecture,
  );
  const files = sourcesFiles(signal);
  return withGpgvKeyCheck(host.runQuery, signal, async (check) => {
    const context: RepositoryContext = {
      apt: host.apt,
      targets,
      sources: files.read,
      verify: (candidates, release) =>
        "bytes" in candidates
          ? check.heldVerifying(candidates, release)
          : check.firstVerifying(candidates, release),
    };
    const keys = new Map<string, Buffer>();
    const repositories: AptRepository[] = [];
    for (const source of vendor) {
      const facts = await repositoryFacts(source, context);
      repositories.push(facts.repository);
      if (facts.key !== undefined) keys.set(facts.key.sha256, facts.key.bytes);
    }
    return {
      repositories,
      keys,
      indexTargets: targets?.entries ?? new Map(),
      limitations: [
        ...files.unreadable.map(
          (file) =>
            `The apt sources file ${file} could not be read, so repositories it lists are not matched.`,
        ),
        ...files.incomplete.map(
          (file) =>
            `The apt sources file ${file} contains unreadable UTF-8. Any affected source entries were withheld.`,
        ),
        ...(targets?.incomplete !== true
          ? []
          : [
              "apt-get indextargets contained unreadable UTF-8. Any affected index paragraphs were withheld.",
            ]),
      ],
    };
  });
};
