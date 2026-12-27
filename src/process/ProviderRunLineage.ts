import type { ProcessLineageObservation } from "./ProcessOwnership.js";
import { observeOwnedProcessLineage } from "./ProcessOwnershipObservation.js";
import type { ProviderProcessLaunch } from "./ProviderProcess.js";

export class ProviderRunLineage {
  #observation: ProcessLineageObservation | null = null;

  reset(): void {
    this.#observation = null;
  }

  async observe(launch: ProviderProcessLaunch | undefined): Promise<void> {
    if (launch?.ownership === undefined) return;
    this.#observation = await observeOwnedProcessLineage(launch.ownership);
  }

  snapshot(): ProcessLineageObservation | null {
    return this.#observation === null
      ? null
      : structuredClone(this.#observation);
  }
}
