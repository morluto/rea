import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { WindowsPrivateRuntime } from "../windows/WindowsPrivateRuntime.js";
import { PrivateRuntimeRootUnavailableError } from "../domain/privateRuntimeRootUnavailableError.js";

import {
  windowsNativeCapabilities,
  type WindowsNativeCapability,
} from "./WindowsAuthority.js";

export interface PrivateRuntimeRootOptions {
  readonly parent?: string;
  readonly prefix?: string;
  readonly platform?: NodeJS.Platform;
}

export type PrivateRuntimeRootCapability =
  | WindowsNativeCapability
  | {
      readonly available: true;
      readonly reason: null;
      readonly proof: "posix-mkdtemp-owner-only";
    };

export const privateRuntimeRootCapability = (
  platform: NodeJS.Platform,
): PrivateRuntimeRootCapability =>
  platform === "win32"
    ? windowsNativeCapabilities(platform).private_runtime_dacl
    : { available: true, reason: null, proof: "posix-mkdtemp-owner-only" };

export class PrivateRuntimeRoot {
  #closePromise: Promise<void> | undefined;
  #keepFilesPromise: Promise<void> | undefined;
  #keptFiles = false;
  #keepRequested = false;

  private constructor(
    readonly path: string,
    private readonly windowsRuntime?: WindowsPrivateRuntime,
  ) {}

  static async create(
    options: PrivateRuntimeRootOptions = {},
  ): Promise<PrivateRuntimeRoot> {
    const platform = options.platform ?? HOST_PLATFORM.platform;
    const capability = privateRuntimeRootCapability(platform);
    if (!capability.available)
      throw new PrivateRuntimeRootUnavailableError(capability.reason, {
        retryable: capability.retryable === true,
      });
    if (platform === "win32") {
      const runtime = WindowsPrivateRuntime.create(
        options.parent ?? tmpdir(),
        options.prefix ?? "rea-provider-",
      );
      return new PrivateRuntimeRoot(runtime.observation.path, runtime);
    }
    const selectedParent = options.parent ?? tmpdir();
    await stat(selectedParent === "" ? selectedParent : `${selectedParent}/.`);
    const parent = await realpath(selectedParent);
    const path = await mkdtemp(join(parent, options.prefix ?? "rea-provider-"));
    return new PrivateRuntimeRoot(path);
  }

  close(): Promise<void> {
    if (this.#keepRequested) return this.keepFiles();
    this.#closePromise ??= (
      this.windowsRuntime === undefined
        ? rm(this.path, { recursive: true, force: true })
        : Promise.resolve().then(() => this.windowsRuntime?.close())
    ).catch((cause: unknown) => {
      this.#closePromise = undefined;
      throw cause;
    });
    return this.#closePromise;
  }

  /**
   * Release owner handles and registration, leaving the directory in place.
   * A later close is a no-op so retained files are not deleted.
   */
  keepFiles(): Promise<void> {
    if (!this.#keepRequested && this.#closePromise !== undefined)
      return this.#closePromise;
    this.#keepRequested = true;
    if (this.#keptFiles && this.#keepFilesPromise !== undefined)
      return this.#keepFilesPromise;
    this.#keepFilesPromise ??= (
      this.windowsRuntime === undefined
        ? Promise.resolve()
        : Promise.resolve().then(() => this.windowsRuntime!.keepFiles())
    )
      .then(() => {
        this.#keptFiles = true;
      })
      .catch((cause: unknown) => {
        this.#keepFilesPromise = undefined;
        throw cause;
      });
    return this.#keepFilesPromise;
  }
}
