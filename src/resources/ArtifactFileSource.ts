import { addAbortListener } from "node:events";
import { isAborted } from "../domain/analysisErrorCore.js";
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

export const assertArtifactFileSelectedSource = async (
  path: string,
  source: StableRegularFileDescriptor,
  diagnosticLabel: string,
): Promise<void> => {
  const [observed, selected] = await Promise.all([
    source.handle.stat(),
    lstat(path).catch((cause: unknown) => {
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

const CANCELLED_ADMISSION_WAIT = Symbol("cancelled artifact admission wait");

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

  read(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    return this.#scope.run(() => this.#verify(signal));
  }

  readSelectedPath(signal?: AbortSignal): Promise<StableRegularFileDescriptor> {
    return this.#scope.run(() => this.#verifySelectedPath(signal));
  }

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

  close(): Promise<void> {
    return this.#scope.close();
  }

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
      let listener: ReturnType<typeof addAbortListener> | undefined;
      try {
        if (
          signal === undefined ||
          pending.signal === signal ||
          this.#owner !== undefined ||
          this.admitted !== undefined
        )
          return await pending.promise;
        const cancellation = new Promise<typeof CANCELLED_ADMISSION_WAIT>(
          (resolve) => {
            listener = addAbortListener(signal, () =>
              resolve(CANCELLED_ADMISSION_WAIT),
            );
          },
        );
        const observed = await Promise.race([pending.promise, cancellation]);
        if (observed !== CANCELLED_ADMISSION_WAIT) return observed;
      } catch (cause: unknown) {
        if (this.#owner === undefined && this.#opening === pending)
          this.#opening = undefined;
        if (
          this.#owner === undefined &&
          pending.signal !== signal &&
          !isAborted(signal) &&
          artifactReadCancelledBy(cause, pending.signal)
        )
          continue;
        throw cause;
      } finally {
        listener?.[Symbol.dispose]();
      }
      throw new ArtifactReaderFailure("cancelled", "Artifact read cancelled", {
        cause: signal.reason,
      });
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
