import { constants, type Stats } from "node:fs";
import { link, mkdtemp, open, realpath, rename } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { AnalysisCleanupLease } from "../resources/index.js";
import { fileHandleMatchesBytes } from "../filesystem/fileHandleMatchesBytes.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { OwnedStagedOutput } from "../filesystem/OwnedStagedOutput.js";
import { sameRegularFileState } from "../filesystem/RegularFile.js";
import { publicationPathMatchesSelection } from "../filesystem/PublicationFileSelection.js";
import { errorMessage } from "../kernel/errorMessage.js";

export interface SkillFileSnapshot {
  readonly bytes: Buffer;
  readonly mode: number;
  readonly state: Stats;
}

export class SkillDestinationChangedError extends Error {
  readonly _tag = "SkillDestinationChangedError";
  constructor(
    readonly path: string,
    cause?: unknown,
  ) {
    super(
      `Skill destination appeared or changed during installation: ${path}`,
      {
        cause,
      },
    );
  }
}

export interface SkillPublicationCleanupOwner {
  readonly path: string;
  readonly kind: "lease";
  readonly resource: string;
  readonly lease: AnalysisCleanupLease;
  close(): Promise<void>;
}

export class SkillFilePreparationFailure extends Error {
  readonly _tag = "SkillFilePreparationFailure";
  constructor(
    readonly publication: SkillPublicationCleanupOwner,
    readonly primary: unknown,
    readonly cleanupCause: unknown,
  ) {
    super(
      `Skill staging cleanup failed for ${publication.path}: ${errorMessage(primary)}; cleanup: ${errorMessage(cleanupCause)}`,
      {
        cause: new AggregateError([primary, cleanupCause]),
      },
    );
  }
}

export class SkillFilePublication {
  #attempted = false;
  #restored = false;
  #publishedState: Stats | undefined;
  readonly kind = "lease";
  readonly resource: string;
  readonly lease: AnalysisCleanupLease;

  private constructor(
    readonly path: string,
    private readonly bytes: Buffer,
    private readonly original: SkillFileSnapshot | undefined,
    private readonly staging: OwnedStagedOutput,
    private readonly owner: OwnedFileHandle,
    private readonly stagedPath: string,
  ) {
    this.resource = staging.directory;
    this.lease = new AnalysisCleanupLease(
      () => staging.close(),
      [staging.directory],
    );
  }

  static async prepare(
    path: string,
    bytes: Buffer,
    original: SkillFileSnapshot | undefined,
  ): Promise<SkillFilePublication> {
    const parent = await realpath(dirname(path));
    const destination = join(parent, basename(path));
    const directory = await mkdtemp(join(parent, ".rea-skill-"));
    const staging = await OwnedStagedOutput.create(directory);
    let publication: SkillFilePublication | undefined;
    try {
      const stagedPath = join(directory, "content");
      const owner = new OwnedFileHandle(
        await open(
          stagedPath,
          constants.O_RDWR |
            constants.O_CREAT |
            constants.O_EXCL |
            (constants.O_NOFOLLOW ?? 0),
          0o600,
        ),
      );
      staging.setFile(owner);
      publication = new SkillFilePublication(
        destination,
        Buffer.from(bytes),
        original,
        staging,
        owner,
        stagedPath,
      );
      await owner.handle.writeFile(bytes);
      const created = await owner.handle.stat();
      if (
        original !== undefined &&
        (created.uid !== original.state.uid ||
          created.gid !== original.state.gid)
      )
        await owner.handle.chown(original.state.uid, original.state.gid);
      await owner.handle.chmod(original?.mode ?? 0o600);
      await owner.handle.sync();
      await staging.assertReadyForPublication(stagedPath);
      return publication;
    } catch (primary: unknown) {
      try {
        await staging.close();
      } catch (cleanupCause: unknown) {
        if (publication === undefined) {
          const lease = new AnalysisCleanupLease(
            () => staging.close(),
            [directory],
          );
          throw new SkillFilePreparationFailure(
            {
              path: destination,
              kind: "lease",
              resource: directory,
              lease,
              close: () => lease.release(),
            },
            primary,
            cleanupCause,
          );
        }
        throw new SkillFilePreparationFailure(
          publication,
          primary,
          cleanupCause,
        );
      }
      throw primary;
    }
  }

  async publish(): Promise<void> {
    await this.staging.assertReadyForPublication(this.stagedPath);
    if (
      !(await publicationPathMatchesSelection(this.path, this.original?.state))
    )
      throw new SkillDestinationChangedError(this.path);
    this.#attempted = true;
    if (this.original === undefined) {
      try {
        await link(this.stagedPath, this.path);
      } catch (cause: unknown) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "EEXIST"
        ) {
          this.#attempted = false;
          throw new SkillDestinationChangedError(this.path, cause);
        }
        throw cause;
      }
    } else {
      await rename(this.stagedPath, this.path);
      this.staging.recordPublishedRename();
    }
    this.#publishedState = await this.owner.handle.stat();
  }

  async assertCurrent(): Promise<void> {
    const before = this.#publishedState;
    if (
      before === undefined ||
      !sameRegularFileState(before, await this.owner.handle.stat())
    )
      throw new SkillDestinationChangedError(this.path);
    await this.#assertReadback(before, this.bytes);
  }

  async restore(): Promise<void> {
    if (!this.#attempted || this.#restored) return;
    if (await publicationPathMatchesSelection(this.path, this.original?.state))
      return;
    await this.assertCurrent();
    if (this.original === undefined)
      throw new Error(
        "First-install skill recovery requires manual removal; pathname deletion cannot prove ownership",
      );
    const original = this.original;
    for (let position = 0; position < original.bytes.length;) {
      const { bytesWritten } = await this.owner.handle.write(
        original.bytes,
        position,
        original.bytes.length - position,
        position,
      );
      if (bytesWritten === 0)
        throw new Error("Skill restoration made no write progress");
      position += bytesWritten;
    }
    await this.owner.handle.truncate(original.bytes.length);
    await this.owner.handle.chmod(original.mode);
    await this.owner.handle.sync();
    await this.#assertReadback(await this.owner.handle.stat(), original.bytes);
    this.#restored = true;
  }

  close(): Promise<void> {
    return this.lease.release();
  }

  async #assertReadback(expected: Stats, bytes: Buffer): Promise<void> {
    await this.#assertNamed(expected);
    if (
      !(await fileHandleMatchesBytes(this.owner.handle, bytes)) ||
      !sameRegularFileState(expected, await this.owner.handle.stat())
    )
      throw new SkillDestinationChangedError(this.path);
    await this.#assertNamed(expected);
  }

  async #assertNamed(expected: Stats): Promise<void> {
    if (
      !(await publicationPathMatchesSelection(this.path, expected)) ||
      expected.ino === 0
    )
      throw new SkillDestinationChangedError(this.path);
  }
}
