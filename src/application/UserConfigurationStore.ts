import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import {
  applyUserConfigurationDefaults,
  parseUserConfig,
  parseUserConfigText,
  type PersistedSetting,
  type UserConfiguration,
  type UserSettings,
} from "../config/userConfig.js";
import {
  analysisErrorWithCleanupDependencies,
  withInheritedCleanupOwnership,
} from "../domain/analysisErrorCleanup.js";
import { ConfigurationError } from "../domain/configurationErrors.js";
import { findDuplicateJsonMember } from "../domain/jsonDuplicateMember.js";
import { err, ok, type Result } from "../domain/result.js";
import { OwnedStagedOutput } from "../filesystem/OwnedStagedOutput.js";
import { RegularFileCleanupFailure } from "../filesystem/OwnedRegularFile.js";
import {
  assertStableRegularFileIdentity,
  NonRegularFileReadError,
  RejectedRegularFileSymlink,
  RegularFileChangedError,
} from "../filesystem/RegularFile.js";
import { errorMessage } from "../kernel/errorMessage.js";
import { systemCodeFromError } from "../kernel/reportedSystemCode.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import {
  bindRegularFileCleanup,
  InvalidUtf8FileError,
  readRegularFileTextSnapshot,
} from "../process/RegularFileRead.js";
import {
  AnalysisCleanupLeaseGroup,
  ArtifactFileCleanupFailure,
  ArtifactReaderFailure,
  ArtifactResourceScope,
  withArtifactRegularFile,
  writeTextFile,
} from "../resources/index.js";
import { resolveClientConfigTransactionPath } from "./ClientConfigPath.js";
import {
  isClientConfigurationCleanupFailure,
  retryClientConfigurationCleanup,
} from "./ClientConfigurationCleanup.js";
import { ClientConfigurationPublication } from "./ClientConfigurationPublication.js";
import { userConfigFilePath } from "./UserConfigurationLocation.js";

const resources = new ArtifactResourceScope();
type ConfigSnapshot = Awaited<ReturnType<typeof readRegularFileTextSnapshot>>;
type FileErrorOptions = ConstructorParameters<typeof ConfigurationError>[1];
const configFileError = (
  path: string,
  detail: string,
  options?: FileErrorOptions,
): ConfigurationError =>
  new ConfigurationError(
    `Cannot use the REA user configuration at ${path}. ${detail}`,
    {
      settings: [{ setting: path, constraint: detail }],
      remediationAction:
        "Check the named file and its parent directory before retrying.",
      ...options,
    },
  );

const configReadFailure = (
  path: string,
  cause: unknown,
): ConfigurationError => {
  const primary =
    cause instanceof RegularFileCleanupFailure &&
    cause.outcome.kind === "failed"
      ? cause.outcome.cause
      : cause;
  const detail =
    primary instanceof NonRegularFileReadError ||
    primary instanceof RejectedRegularFileSymlink
      ? "could not be read as a regular JSON file"
      : primary instanceof InvalidUtf8FileError
        ? "must be valid UTF-8"
        : primary instanceof RegularFileChangedError
          ? "changed while being read; retry after the edit finishes"
          : "could not be read";
  const cleanup =
    cause instanceof RegularFileCleanupFailure
      ? { reason: errorMessage(cause.cleanupCause), resources: [cause.path] }
      : cause instanceof ArtifactReaderFailure
        ? cause.cleanup
        : undefined;
  const failure = configFileError(path, detail, { cause, cleanup });
  bindRegularFileCleanup(cause, failure);
  return failure;
};

const readConfigSnapshot = async (
  path: string,
  symlinks: "follow" | "reject",
): Promise<Result<ConfigSnapshot | undefined, ConfigurationError>> => {
  try {
    return ok(await readRegularFileTextSnapshot(path, { symlinks, resources }));
  } catch (cause: unknown) {
    return systemCodeFromError(cause) === "ENOENT"
      ? ok(undefined)
      : err(configReadFailure(path, cause));
  }
};

const configJson = (text: string): string => text.replace(/^\uFEFF/u, "");

const parseConfigSnapshot = (
  path: string,
  snapshot: ConfigSnapshot | undefined,
): Result<UserSettings, ConfigurationError> => {
  if (snapshot === undefined) return ok({});
  const result = parseUserConfigText(configJson(snapshot.text));
  if (result.ok) return result;
  const detail = result.error.settings
    .map(({ setting, constraint }) => `${setting}: ${constraint}`)
    .join(", ");
  return err(configFileError(path, detail, { cause: result.error }));
};

export const loadUserConfigurationDefaults = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): Promise<Result<UserSettings, ConfigurationError>> => {
  const path = userConfigFilePath(environment, platform);
  const input = await readConfigSnapshot(path, "follow");
  return input.ok ? parseConfigSnapshot(path, input.value) : input;
};

export const loadUserConfiguration = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): Promise<Result<UserConfiguration, ConfigurationError>> => {
  const defaults = await loadUserConfigurationDefaults(environment, platform);
  return defaults.ok
    ? ok(applyUserConfigurationDefaults(environment, defaults.value))
    : defaults;
};

const configWriteFailure = async (
  path: string,
  cause: unknown,
): Promise<ConfigurationError> => {
  if (isClientConfigurationCleanupFailure(cause)) {
    const retry = await retryClientConfigurationCleanup(cause, resources);
    const failure = configFileError(
      path,
      "could not complete the configuration write",
      {
        cause: retry.primary,
        cleanup: retry.cleanup,
      },
    );
    if (retry.cleanupLeases.length > 0)
      new AnalysisCleanupLeaseGroup(failure, retry.cleanupLeases);
    return failure;
  }
  if (cause instanceof ArtifactReaderFailure && cause.cleanup !== undefined) {
    const failure = configFileError(
      path,
      "could not release resources from an earlier edit",
      {
        cause,
        cleanup: cause.cleanup,
      },
    );
    bindRegularFileCleanup(cause, failure);
    return failure;
  }
  return configFileError(
    path,
    cause instanceof RegularFileChangedError
      ? "changed during the edit; retry with the current file"
      : "could not write the configuration",
    { cause },
  );
};

const serializeConfig = (settings: UserSettings): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(settings).sort(([a], [b]) => a.localeCompare(b)),
    ),
    null,
    2,
  ) + "\n";

class HardLinkedBackupError extends Error {}

const restrictExistingBackup = async (
  backup: string,
): Promise<Result<boolean, ConfigurationError>> => {
  try {
    await withArtifactRegularFile(
      backup,
      resources,
      undefined,
      async (file) => {
        if (file.initial.nlink > 1) throw new HardLinkedBackupError(backup);
        await file.handle.chmod(0o600);
        const after = await file.handle.stat();
        if (
          after.nlink > 1 ||
          (HOST_PLATFORM.platform !== "win32" && (after.mode & 0o777) !== 0o600)
        )
          throw new RegularFileChangedError(backup);
        await assertStableRegularFileIdentity(file.handle, backup, after, {
          symlinks: "reject",
        });
      },
    );
    return ok(true);
  } catch (cause: unknown) {
    if (systemCodeFromError(cause) === "ENOENT") return ok(false);
    const cleanupFailure =
      cause instanceof ArtifactFileCleanupFailure
        ? cause.fileCleanupFailure
        : cause;
    const primary =
      cleanupFailure instanceof RegularFileCleanupFailure &&
      cleanupFailure.outcome.kind === "failed"
        ? cleanupFailure.outcome.cause
        : cause;
    const cleanup =
      cause instanceof RegularFileCleanupFailure
        ? { reason: errorMessage(cause.cleanupCause), resources: [cause.path] }
        : cause instanceof ArtifactReaderFailure
          ? cause.cleanup
          : undefined;
    const failure = configFileError(
      backup,
      primary instanceof NonRegularFileReadError ||
        primary instanceof RejectedRegularFileSymlink
        ? "The backup is not a regular file, so the original configuration cannot be preserved there"
        : primary instanceof HardLinkedBackupError
          ? "The backup has multiple hard links, so the original configuration cannot be preserved there"
          : primary instanceof RegularFileChangedError
            ? "The backup changed while it was being checked; retry the edit"
            : "The existing backup could not be secured before preserving the original configuration",
      { cause, cleanup },
    );
    bindRegularFileCleanup(cause, failure);
    return err(failure);
  }
};

const preserveOriginal = async (
  path: string,
  text: string,
): Promise<Result<void, ConfigurationError>> => {
  const backup = `${path}.rea.backup`;
  const existing = await restrictExistingBackup(backup);
  if (!existing.ok) return existing;
  if (existing.value) return ok(undefined);
  const write = await writeTextFile(text, backup, false, resources);
  if (write.ok) return ok(undefined);
  if (write.error.reason === "exists" || write.error.reason === "not-file") {
    const raced = await restrictExistingBackup(backup);
    if (!raced.ok) return raced;
    if (raced.value) return ok(undefined);
  }
  return err(
    withInheritedCleanupOwnership(
      configFileError(backup, "could not preserve the original configuration", {
        cause: write.error,
        cleanup: write.error.cleanup,
      }),
      write.error,
    ),
  );
};

const publishEdit = async (
  path: string,
  text: string,
  input: ConfigSnapshot | undefined,
): Promise<Result<void, ConfigurationError>> => {
  const transactionPath = await resolveClientConfigTransactionPath(path);
  if (transactionPath === undefined)
    return err(configFileError(path, "could not resolve the edit destination"));
  if (input !== undefined) {
    const backup = await preserveOriginal(transactionPath, input.text);
    if (!backup.ok) return backup;
  }
  const publication = await ClientConfigurationPublication.write(
    transactionPath,
    text,
    input?.text,
    { requestedPath: path, state: input?.state },
  );
  await publication.verify(async () => {
    const current = await readRegularFileTextSnapshot(publication.path, {
      resources,
      symlinks: "reject",
    });
    await publication.assertCurrent(current.text);
  });
  return ok(undefined);
};

interface UserConfigEdit {
  readonly settings: UserSettings;
  readonly removed: readonly PersistedSetting[];
}

const reviseConfig = async (
  path: string,
  settings: UserSettings,
  remove: readonly PersistedSetting[],
): Promise<Result<UserConfigEdit, ConfigurationError>> => {
  const input = await readConfigSnapshot(path, "reject");
  if (!input.ok) return input;
  const before = parseConfigSnapshot(path, input.value);
  if (!before.ok) return before;
  const next = { ...before.value, ...settings };
  const removed = [...new Set(remove)].filter((key) =>
    Object.hasOwn(next, key),
  );
  for (const key of removed) delete next[key];
  const text = serializeConfig(next);
  if (serializeConfig(before.value) !== text) {
    if (input.value !== undefined) {
      const duplicate = findDuplicateJsonMember(configJson(input.value.text));
      if (duplicate !== undefined)
        return err(
          configFileError(
            path,
            `rewriting the file would discard a duplicate declaration of ${JSON.stringify(duplicate.name)}`,
            {
              remediationAction:
                "Keep one declaration for each setting in the file, then retry the edit.",
            },
          ),
        );
    }
    const publication = await publishEdit(path, text, input.value);
    if (!publication.ok) return publication;
  }
  return ok({ settings: next, removed });
};

export const invalidUserConfigRequest = (
  settings: ConfigurationError["settings"],
  cause?: ConfigurationError,
): ConfigurationError =>
  new ConfigurationError("Invalid rea config request", {
    settings,
    cause,
    remediationAction:
      "Run rea config --help, then correct the options or values in your rea config command and retry.",
  });

export const updateUserConfig = async (
  environment: Readonly<NodeJS.ProcessEnv>,
  settings: UserSettings,
  remove: readonly PersistedSetting[],
  platform: NodeJS.Platform = HOST_PLATFORM.platform,
): Promise<UserConfigEdit> => {
  const path = userConfigFilePath(environment, platform);
  const checked = parseUserConfig(settings);
  if (!checked.ok)
    throw invalidUserConfigRequest(checked.error.settings, checked.error);
  const conflicts = remove.filter((name) => Object.hasOwn(settings, name));
  if (conflicts.length > 0)
    throw invalidUserConfigRequest(
      conflicts.map((setting) => ({
        setting,
        constraint: "a setting cannot be set and unset in the same edit",
      })),
    );

  if (resources.hasPending) {
    try {
      await resources.retryCleanup();
    } catch (cause: unknown) {
      throw await configWriteFailure(path, cause);
    }
  }
  const hasNewSettings = Object.keys(checked.value).length > 0;
  if (hasNewSettings)
    await mkdir(dirname(path), { recursive: true }).catch((cause: unknown) => {
      throw configFileError(
        path,
        "could not create the configuration directory",
        { cause },
      );
    });
  const lock = `${path}.lock`;
  try {
    await mkdir(lock);
  } catch (cause: unknown) {
    if (systemCodeFromError(cause) === "ENOENT" && !hasNewSettings)
      return { settings: {}, removed: [] };
    if (systemCodeFromError(cause) === "EEXIST")
      throw configFileError(
        path,
        `another edit holds ${lock}. Retry after it finishes. If a previous process was interrupted, remove the empty lock directory after confirming no edit is active`,
        { cause },
      );
    throw configFileError(path, "could not acquire the configuration lock", {
      cause,
    });
  }

  const lockOwner = await OwnedStagedOutput.create(lock);
  const edit = await reviseConfig(path, checked.value, remove).catch(
    async (cause: unknown) => err(await configWriteFailure(path, cause)),
  );
  const release = await resources.release({
    kind: "staged-output",
    resource: lock,
    output: lockOwner,
  });
  if (release.kind === "failed") {
    const failure = configFileError(
      lock,
      "could not release the configuration lock",
      {
        cause: release.cause,
        cleanup: { reason: errorMessage(release.cause), resources: [lock] },
      },
    );
    release.lease.bindCleanupError(failure);
    throw edit.ok
      ? failure
      : analysisErrorWithCleanupDependencies(edit.error, failure, "config");
  }
  if (!edit.ok) throw edit.error;
  return edit.value;
};
