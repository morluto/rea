import { addAbortListener } from "node:events";

import { ZipReader, type FileEntry } from "@zip.js/zip.js";

import { decodeInfoPlistValue } from "../../domain/apple/infoPlist.js";
import {
  PROVISIONING_PROFILE_FORMAT,
  type InspectProvisioningProfileInput,
} from "../../domain/apple/provisioningProfile.js";
import { AnalysisInputError } from "../../domain/analysisErrorCore.js";
import { boundedList } from "../../domain/boundedList.js";
import type { PrefixedByteSource } from "../../domain/byteSource.js";
import {
  decodeLimit,
  malformedInput,
  ParseFailureError,
  unrecognizedInput,
} from "../../domain/parseFailure.js";
import { zipLogicalPath } from "../../domain/zipLogicalPath.js";
import { isRecord } from "../../kernel/isRecord.js";
import {
  ArtifactReaderFailure,
  assertArtifactReadActive,
  checkZipPackageShortfall,
  isZipFileEntry,
  RandomAccessZipReader,
  readBoundedZipMember,
  throwZipPackageFailure,
  Zip64TailReader,
  zipDirectoryRecords,
  zipEntryPath,
  ZIP_READER_OPTIONS,
} from "../../resources/index.js";

const INFO_PLIST_BYTES = 16 * 1024 * 1024;
const PAYLOAD_APP = /^Payload\/[^/]+\.app(?=\/)/iu;
const EMBEDDED_PROFILE = "embedded.mobileprovision";
const NAMED_BUNDLES = 8;

export type IpaExecutable =
  | {
      readonly status: "read";
      readonly path: string;
      readonly bytes: Uint8Array;
    }
  | {
      readonly status: "unavailable";
      readonly path: string | null;
      readonly reason: string;
    };

export interface IpaBundle {
  readonly path: string;
  readonly profile: {
    readonly path: string;
    readonly bytes: Uint8Array;
  } | null;
  readonly executable: IpaExecutable;
  readonly otherProfiles: readonly string[];
}

const selectionError = (
  operation: string,
  message: string,
  bundles: readonly string[],
): AnalysisInputError => {
  const { items: named, omitted } = boundedList(bundles, NAMED_BUNDLES);
  return new AnalysisInputError(
    operation,
    {
      conformsToInputContract: true,
      userMessage: message,
      remediationAction:
        named.length === 0
          ? "Select a bundle directory that is inside the IPA, then retry."
          : `Set bundle_path to one of these bundles, then retry: ${named.join(", ")}${omitted === 0 ? "" : ` (and ${String(omitted)} more)`}.`,
    },
    [{ path: ["bundle_path"], reason: "invalid_value", message }],
  );
};

const selectBundle = (
  operation: string,
  members: IpaMembers,
  selected: string | undefined,
): string => {
  const apps = new Set<string>();
  for (const path of members.keys()) {
    const app = PAYLOAD_APP.exec(path)?.[0];
    if (app !== undefined) apps.add(app);
  }
  if (selected !== undefined) {
    const bundle = selected.replace(/\/+$/u, "");
    for (const path of members.keys())
      if (path.startsWith(`${bundle}/`)) return bundle;
    throw selectionError(
      operation,
      `The IPA has no ${JSON.stringify(selected)} bundle.`,
      [...apps],
    );
  }
  const [app, ...others] = apps;
  if (app === undefined)
    throw unrecognizedInput(
      PROVISIONING_PROFILE_FORMAT,
      "The selected ZIP is not an IPA: it has no Payload/*.app bundle",
    );
  if (others.length > 0)
    throw selectionError(
      operation,
      "The IPA has more than one app in Payload.",
      [...apps],
    );
  return app;
};

const executableName = (plist: Uint8Array): string => {
  const value = decodeInfoPlistValue(Buffer.from(plist), [
    "CFBundleExecutable",
  ]);
  const name = isRecord(value) ? value.CFBundleExecutable : undefined;
  if (typeof name !== "string" || name === "" || name.includes("/"))
    throw malformedInput("plist", "Info.plist names no usable executable");
  return name;
};

type IpaMembers = ReadonlyMap<string, readonly FileEntry[]>;
type MemberReader = (
  path: string,
  maximum: number,
  limit: string,
) => Promise<Uint8Array | null>;

const ipaFailure = (cause: unknown, method?: number): never =>
  throwZipPackageFailure(cause, PROVISIONING_PROFILE_FORMAT, "IPA", method);

const readMembers = async (
  reader: ZipReader<unknown>,
  zipSource: RandomAccessZipReader,
  maximum: number,
  signal?: AbortSignal,
): Promise<IpaMembers> => {
  const members = new Map<string, FileEntry[]>();
  let entries = 0;
  try {
    for await (const { entry, declaredEntries } of zipDirectoryRecords(
      reader,
    )) {
      assertArtifactReadActive(signal);
      if (entries >= maximum)
        throw decodeLimit(
          PROVISIONING_PROFILE_FORMAT,
          `The IPA declares ${String(declaredEntries)} entries, above the ${String(maximum)}-entry budget.`,
          { name: "max_entries", maximum, required: declaredEntries },
        );
      entries += 1;
      if (!isZipFileEntry(entry)) continue;
      const path = zipLogicalPath(zipEntryPath(entry));
      const sharing = members.get(path);
      if (sharing === undefined) members.set(path, [entry]);
      else sharing.push(entry);
    }
    return members;
  } catch (cause: unknown) {
    await checkZipPackageShortfall(
      cause,
      zipSource,
      PROVISIONING_PROFILE_FORMAT,
      maximum,
      signal,
    );
    return ipaFailure(cause);
  }
};

const memberReader =
  (members: IpaMembers, signal: AbortSignal): MemberReader =>
  async (path, maximum, limit) => {
    const [entry, repeated] = members.get(path) ?? [];
    if (entry === undefined) return null;
    if (repeated !== undefined)
      throw malformedInput(
        PROVISIONING_PROFILE_FORMAT,
        `The IPA has more than one ${JSON.stringify(path)}`,
      );
    if (entry.encrypted)
      throw malformedInput(
        PROVISIONING_PROFILE_FORMAT,
        `${JSON.stringify(path)} is encrypted`,
      );
    try {
      return await readBoundedZipMember(entry, signal, maximum, (required) =>
        decodeLimit(
          PROVISIONING_PROFILE_FORMAT,
          `${JSON.stringify(path)} exceeds the ${String(maximum)}-byte ${limit} budget`,
          {
            name: limit,
            maximum,
            ...(required === undefined ? {} : { required }),
          },
        ),
      );
    } catch (cause: unknown) {
      return ipaFailure(cause, entry.compressionMethod);
    }
  };

const readExecutable = async (
  read: MemberReader,
  bundle: string,
  maximum: number,
): Promise<IpaExecutable> => {
  let path: string | null = null;
  try {
    const plist = await read(
      `${bundle}/Info.plist`,
      INFO_PLIST_BYTES,
      "Info.plist",
    );
    if (plist === null)
      throw malformedInput("plist", "The bundle has no Info.plist");
    path = `${bundle}/${executableName(plist)}`;
    const bytes = await read(path, maximum, "max_executable_bytes");
    if (bytes === null)
      throw malformedInput(
        PROVISIONING_PROFILE_FORMAT,
        `The IPA has no ${JSON.stringify(path)}`,
      );
    return { status: "read", path, bytes };
  } catch (cause: unknown) {
    if (!(cause instanceof ParseFailureError)) throw cause;
    return { status: "unavailable", path, reason: cause.message };
  }
};

export const readIpaBundle = async (
  operation: string,
  source: PrefixedByteSource,
  input: InspectProvisioningProfileInput,
  signal?: AbortSignal,
): Promise<IpaBundle> => {
  const zipSource = new RandomAccessZipReader(source, input.path);
  const reader = new ZipReader(
    new Zip64TailReader(zipSource),
    ZIP_READER_OPTIONS,
  );
  const zipAbort = new AbortController();
  const subscription =
    signal &&
    addAbortListener(signal, () => {
      zipAbort.abort(
        new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
          cause: signal.reason,
        }),
      );
    });
  try {
    assertArtifactReadActive(signal);
    const members = await readMembers(
      reader,
      zipSource,
      input.max_entries,
      signal,
    );
    const read = memberReader(members, zipAbort.signal);
    const bundle = selectBundle(operation, members, input.bundle_path);
    const profilePath = `${bundle}/${EMBEDDED_PROFILE}`;
    const profile = await read(
      profilePath,
      input.max_profile_bytes,
      "max_profile_bytes",
    );
    return {
      path: bundle,
      profile: profile === null ? null : { path: profilePath, bytes: profile },
      executable: await readExecutable(
        read,
        bundle,
        input.max_executable_bytes,
      ),
      otherProfiles: [...members.keys()].filter(
        (path) => path.endsWith(`/${EMBEDDED_PROFILE}`) && path !== profilePath,
      ),
    };
  } finally {
    subscription?.[Symbol.dispose]();
    await reader.close().catch(() => undefined);
  }
};
