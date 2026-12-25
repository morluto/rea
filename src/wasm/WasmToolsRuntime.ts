import {
  AnalysisCleanupLease,
  AnalysisCleanupLeaseGroup,
  ArtifactReaderFailure,
  type ArtifactResourceScope,
} from "../resources/index.js";
import type { AnalysisError } from "../domain/analysisErrorBase.js";
import type { PrivateRuntimeRoot } from "../process/PrivateRuntimeRoot.js";
import type { ProviderProcessSupervisor } from "../process/ProviderProcess.js";
import { OwnedCommandFailure } from "../process/OwnedCommand.js";

export class WasmToolsRuntime {
  readonly lease: AnalysisCleanupLease;
  readonly path: string;
  readonly #commands = new Map<
    ProviderProcessSupervisor,
    AnalysisCleanupLease
  >();
  #unknownCommand: string | undefined;

  constructor(root: Pick<PrivateRuntimeRoot, "path" | "close">) {
    this.path = root.path;
    this.lease = new AnalysisCleanupLease(async () => {
      const pending = [...this.#commands.values()].filter(
        (lease) => !lease.released,
      );
      if (pending.length > 0 || this.#unknownCommand !== undefined)
        throw new ArtifactReaderFailure(
          "unavailable",
          "wasm-tools commands must stop before runtime removal",
          {
            cleanup: {
              reason:
                this.#unknownCommand ??
                "wasm-tools command cleanup remains incomplete",
              resources: [
                ...new Set([
                  root.path,
                  ...pending.flatMap((lease) => lease.cleanupResources ?? []),
                ]),
              ],
            },
          },
        );
      await root.close();
    }, [root.path]);
  }

  retainCommandFailure(
    cause: unknown,
    failure: AnalysisError,
    resources: ArtifactResourceScope,
  ): void {
    if (
      !(cause instanceof OwnedCommandFailure) ||
      cause.cleanupFailure === null
    )
      return;
    const owner = cause.cleanupOwner;
    if (owner === undefined) {
      this.#unknownCommand = cause.cleanupFailure;
      return;
    }
    let lease = this.#commands.get(owner);
    if (lease === undefined) {
      lease = new AnalysisCleanupLease(async () => {
        const stopped = await owner.stop();
        if (stopped.status === "incomplete")
          throw new ArtifactReaderFailure("unavailable", stopped.reason, {
            cleanup: { reason: stopped.reason, resources: cause.resources },
          });
      }, cause.resources);
      this.#commands.set(owner, lease);
      resources.retain({
        kind: "lease",
        resource: cause.resources[0] ?? this.path,
        lease,
      });
    }
    new AnalysisCleanupLeaseGroup(failure, [lease]);
  }
}
