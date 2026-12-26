import type {
  AnalysisCleanupReleaseClaim,
  AnalysisError,
} from "./analysisErrorBase.js";

export class AnalysisCleanupRelease implements AnalysisCleanupReleaseClaim {
  #released = false;

  get cleanupReleased(): boolean {
    return this.#released;
  }

  bind<T extends AnalysisError>(error: T): T {
    return error.bindCleanupReleaseClaim(this);
  }

  bindUnowned<T extends AnalysisError>(error: T): T {
    return error.cleanupIncomplete && !error.hasCleanupOwner
      ? this.bind(error)
      : error;
  }

  confirm(): void {
    this.#released = true;
  }
}
