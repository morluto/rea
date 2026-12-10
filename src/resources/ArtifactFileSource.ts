import { lstat, type FileHandle } from "node:fs/promises";
import { artifactIntegrityDetails } from "../domain/artifactIntegrity.js";
import { OwnedFileHandle } from "../filesystem/OwnedFileHandle.js";
import { readFileHandleChunks } from "../filesystem/readFileHandleChunks.js";
import {
  RegularFileAdmissionFailure,
  openRegularFile,
  sameRegularFileState,
  type StableRegularFileDescriptor,
} from "../filesystem/RegularFile.js";
import {
  artifactSelectedPathErrno,
  artifactReadCancelledBy,
  assertArtifactReadActive,
} from "./ArtifactFileOperation.js";
import { ArtifactReaderFailure } from "./ArtifactReader.js";
import { ArtifactResourceScope } from "./ArtifactResourceScope.js";
import {
  digestReadableToCompletion,
  type StreamDigestObserver,
} from "./StreamDigest.js";
import { artifactFileAdmissionFailure } from "./ArtifactFileAdmission.js";

/** Verify an admitted descriptor against the regular file still named by its path. */
export const assertArtifactFileSelectedSource = async (
  path: string,
  source: StableRegularFileDescriptor,
  diagnosticLabel: string,
): Promise<void> => {
  const [observed, selected] = await Promise.all([
    source.handle.stat(),
    lstat(path).catch((cause: unknown) => {
      // Admission already established this selected name. Its disappearance
      // or a replaced ancestor is a source change, not an unrelated I/O fault.
      if (artifactSelectedPathErrno(cause) !== undefined)
        throw new ArtifactReaderFailure(
          "integrity",
          `${diagnosticLabel} source identity changed: ${path}`,
          { cause, integrityCheck: "container-identity" },
        );
      throw cause;
    }),
  ]);
  if (
    !sameRegularFileState(source.initial, observed) ||
    !sameRegularFileState(source.initial, selected)
  )
    throw new ArtifactReaderFailure(
      "integrity",
      `${diagnosticLabel} source identity changed: ${path}`,
      { integrityCheck: "container-identity" },
    );
};

/** One persistent descriptor and hash binding, borrowing caller-admitted sources. */
export class ArtifactFileSource {
  readonly #scope = new ArtifactResourceScope();
  #owner: OwnedFileHandle | undefined;
  #opening:
    | {
        readonly signal: AbortSignal | undefined;
        readonly promise: Promise<StableRegularFileDescriptor>;
      }
    | undefined;
  #boundSha256: string | undefined;

  constructor(
    private readonly path: string,
    private readonly diagnosticLabel: string,
    private readonly admitted?: StableRegularFileDescriptor,
  ) {
    this.#scope.addCloseHook(async () => {
      if (this.#owner !== undefined) {
        await this.#owner.close();
        this.#owner = undefined;
      }
      this.#opening = undefined;
      this.#boundSha256 = undefined;
    });
  }

  /** Verify the admitted descriptor; the selected pathname is not reinterpreted. */
  read(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    return this.#scope.run(() => this.#verify(signal));
  }

  /** Verify both the descriptor and the file currently at the caller-selected path. */
  readSelectedPath(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    return this.#scope.run(() => this.#verifySelectedPath(signal));
  }

  /** Bind verified bytes to the inventory's expected whole-carrier identity.
   * An observer receives provisional bytes. Publish its facts only after binding succeeds.
   */
  bindSha256(
    expectedSha256: string,
    signal?: AbortSignal,
    observe?: StreamDigestObserver,
  ): Promise<void> {
    return this.#scope.run(() =>
      this.#bind(
        expectedSha256,
        signal,
        () => this.#verify(signal),
        () => this.#verify(),
        observe,
      ),
    );
  }

  /** Bind carrier bytes while the selected pathname continues to name the same source. */
  bindSelectedPathSha256(
    expectedSha256: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.#scope.run(() =>
      this.#bind(
        expectedSha256,
        signal,
        () => this.#verifySelectedPath(signal),
        () => this.#verifySelectedPath(),
      ),
    );
  }

  /** Join admitted operations before closing; failed descriptor ownership stays retained. */
  close(): Promise<void> {
    return this.#scope.close();
  }

  /**
   * Digest the bound descriptor's bytes; only the SHA-256 identity is used.
   * A fully delivered digest is returned even when cancellation arrives
   * after its last chunk, so the caller validates the source first.
   */
  async #sha256(
    handle: FileHandle,
    signal: AbortSignal | undefined,
    observe?: StreamDigestObserver,
  ): Promise<string> {
    const { sha256 } = await digestReadableToCompletion(
      readFileHandleChunks(handle, {
        signal,
        cancellationFailure: (reason) =>
          new ArtifactReaderFailure(
            "cancelled",
            `${this.diagnosticLabel} verification cancelled`,
            { cause: reason },
          ),
      }),
      signal,
      undefined,
      observe,
    );
    return sha256;
  }

  async #bind(
    expectedSha256: string,
    signal: AbortSignal | undefined,
    verify: () => Promise<StableRegularFileDescriptor>,
    verifyCompletion: () => Promise<StableRegularFileDescriptor>,
    observe?: StreamDigestObserver,
  ): Promise<void> {
    const { handle } = await verify();
    const observed =
      observe === undefined && this.#boundSha256 !== undefined
        ? this.#boundSha256
        : await this.#sha256(handle, signal, observe);
    // A completed digest needs source validation before late cancellation can
    // decide the outcome; unverified bytes must not establish a contradiction.
    await verifyCompletion();
    if (observed !== expectedSha256)
      throw new ArtifactReaderFailure(
        "integrity",
        `${this.diagnosticLabel} carrier changed after inventory`,
        { integrityCheck: "container-identity" },
        artifactIntegrityDetails(
          ".",
          { algorithm: "sha256", digest: expectedSha256 },
          observed,
          false,
        ),
      );
    assertArtifactReadActive(signal);
    this.#boundSha256 = observed;
  }

  async #verify(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    assertArtifactReadActive(signal);
    const source = await this.#open(signal);
    const observed = await source.handle.stat();
    if (!sameRegularFileState(source.initial, observed))
      throw new ArtifactReaderFailure(
        "integrity",
        `${this.diagnosticLabel} source identity changed: ${this.path}`,
        { integrityCheck: "container-identity" },
      );
    assertArtifactReadActive(signal);
    return source;
  }

  async #verifySelectedPath(
    signal?: AbortSignal,
  ): Promise<StableRegularFileDescriptor> {
    assertArtifactReadActive(signal);
    const source = await this.#open(signal);
    await assertArtifactFileSelectedSource(
      this.path,
      source,
      this.diagnosticLabel,
    );
    assertArtifactReadActive(signal);
    return source;
  }

  async #open(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    for (;;) {
      assertArtifactReadActive(signal);
      const pending = (this.#opening ??= {
        signal,
        promise: this.#admit(signal),
      });
      try {
        return await pending.promise;
      } catch (cause: unknown) {
        // A failed close still owns its descriptor until source shutdown.
        if (this.#owner === undefined && this.#opening === pending)
          this.#opening = undefined;
        if (
          this.#owner === undefined &&
          pending.signal !== signal &&
          signal?.aborted !== true &&
          artifactReadCancelledBy(cause, pending.signal)
        )
          continue;
        throw cause;
      }
    }
  }

  async #admit(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    try {
      if (this.admitted !== undefined)
        return {
          handle: this.admitted.handle,
          initial: this.admitted.initial,
        };
      const source = await openRegularFile(this.path, {
        symlinks: "reject",
        signal,
      });
      this.#owner = new OwnedFileHandle(source.handle);
      return source;
    } catch (cause: unknown) {
      if (cause instanceof RegularFileAdmissionFailure)
        this.#owner = cause.owner;
      throw artifactFileAdmissionFailure(
        this.path,
        this.diagnosticLabel,
        cause,
      );
    }
  }
}
