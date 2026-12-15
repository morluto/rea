import { TestRunner } from "vitest";

import type { ProcessOwnershipHost } from "../src/process/ProcessOwnership.js";

/**
 * Retire each isolated graph's native cache and shell stub dispatcher when its
 * test worker stops. Forked workers do not run `process.on("exit")` hooks.
 */
export default class ProcessOwnershipRunner extends TestRunner {
  readonly #registeredHosts = new WeakSet<ProcessOwnershipHost>();
  readonly #registeredStubOwners = new WeakSet<() => Promise<void>>();

  async onBeforeRunFiles(): Promise<void> {
    const { systemProcessOwnershipHost } =
      await import("../src/process/ProcessOwnershipObservation.js");
    const { closeShellStubDispatcher } =
      await import("./fixtures/shellStub.js");
    if (this.onCleanupWorkerContext === undefined)
      throw new Error("The test pool does not support worker resource cleanup");
    if (!this.#registeredHosts.has(systemProcessOwnershipHost)) {
      this.#registeredHosts.add(systemProcessOwnershipHost);
      this.onCleanupWorkerContext(() => systemProcessOwnershipHost.close?.());
    }
    if (!this.#registeredStubOwners.has(closeShellStubDispatcher)) {
      this.#registeredStubOwners.add(closeShellStubDispatcher);
      this.onCleanupWorkerContext(closeShellStubDispatcher);
    }
  }
}
