import { TestRunner } from "vitest";

import type { ProcessOwnershipHost } from "../src/process/ProcessOwnership.js";
import { HOST_PLATFORM } from "../src/platform/HostPlatform.js";

export default class ProcessOwnershipRunner extends TestRunner {
  readonly #registeredHosts = new WeakSet<ProcessOwnershipHost>();
  readonly #registeredStubOwners = new WeakSet<() => Promise<void>>();

  async onBeforeRunFiles(): Promise<void> {
    const host =
      HOST_PLATFORM.platform === "darwin"
        ? (await import("../src/process/ProcessOwnershipObservation.js"))
            .systemProcessOwnershipHost
        : undefined;
    const { closeShellStubDispatcher } =
      await import("./fixtures/shellStub.js");
    if (this.onCleanupWorkerContext === undefined)
      throw new Error("The test pool does not support worker resource cleanup");
    if (host && !this.#registeredHosts.has(host)) {
      this.#registeredHosts.add(host);
      this.onCleanupWorkerContext(() => host.close?.());
    }
    if (!this.#registeredStubOwners.has(closeShellStubDispatcher)) {
      this.#registeredStubOwners.add(closeShellStubDispatcher);
      this.onCleanupWorkerContext(closeShellStubDispatcher);
    }
  }
}
