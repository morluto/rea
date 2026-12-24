import type {
  AnalysisError,
  AnalysisCleanupReleaseClaim,
  AnalysisCleanupResourceOwner,
} from "../domain/analysisErrorBase.js";

export class AnalysisCleanupLease {
  #released = false;
  #releasePromise: Promise<void> | undefined;
  readonly #groups = new Set<AnalysisCleanupLeaseGroup>();

  get released(): boolean {
    return this.#released;
  }

  readonly #resourceOwner: AnalysisCleanupResourceOwner | undefined;
  readonly #resources: readonly string[] | undefined;

  get cleanupResources(): readonly string[] | undefined {
    if (this.#released) return [];
    return this.#resourceOwner === undefined
      ? this.#resources
      : this.#resourceOwner.cleanupResources;
  }

  static forCloseOwner(
    owner: {
      close(): Promise<void>;
      readonly cleanupResources?: readonly string[] | undefined;
    },
    resource: string,
  ): AnalysisCleanupLease {
    return new AnalysisCleanupLease(
      () => owner.close(),
      !("cleanupResources" in owner)
        ? [resource]
        : {
            get cleanupResources() {
              return owner.cleanupResources;
            },
          },
    );
  }

  constructor(
    private readonly cleanup: () => Promise<void>,
    resources?: readonly string[] | AnalysisCleanupResourceOwner,
  ) {
    if (resources !== undefined && "cleanupResources" in resources) {
      this.#resourceOwner = resources;
      this.#resources = undefined;
    } else {
      this.#resourceOwner = undefined;
      this.#resources = resources === undefined ? undefined : [...resources];
    }
  }

  asCloseOwner(): AnalysisCleanupResourceOwner & { close(): Promise<void> } {
    const lease = this;
    return {
      close: () => this.release(),
      get cleanupResources() {
        return lease.cleanupResources;
      },
    };
  }

  release(): Promise<void> {
    if (this.#released) return Promise.resolve();
    if (this.#releasePromise !== undefined) return this.#releasePromise;
    const attempt = Promise.resolve()
      .then(async () => {
        await this.cleanup();
        this.#released = true;
        for (const group of this.#groups) group.ownerReleased(this);
        this.#groups.clear();
      })
      .finally(() => {
        if (this.#releasePromise === attempt) this.#releasePromise = undefined;
      });
    this.#releasePromise = attempt;
    return attempt;
  }

  bindCleanupError(error: AnalysisError): void {
    new AnalysisCleanupLeaseGroup(error, [this], {
      preserveResourceAttribution: true,
    });
  }

  bindCleanupGroup(group: AnalysisCleanupLeaseGroup): void {
    if (this.#released) {
      group.ownerReleased(this);
      return;
    }
    for (const retained of this.#groups)
      if (!retained.hasLiveError) this.#groups.delete(retained);
    this.#groups.add(group);
  }
}

export class AnalysisCleanupLeaseGroup implements AnalysisCleanupReleaseClaim {
  readonly #error: WeakRef<AnalysisError>;
  readonly #pending: Set<AnalysisCleanupLease>;

  constructor(
    error: AnalysisError,
    owners: readonly AnalysisCleanupLease[],
    options: { readonly preserveResourceAttribution?: boolean } = {},
  ) {
    this.#error = new WeakRef(error);
    this.#pending = new Set(owners);
    if (this.#pending.size === 0) return;
    error.bindCleanupReleaseClaim(this);
    if (options.preserveResourceAttribution === true)
      error.bindCleanupCompletionOwner(this);
    else error.bindCleanupResourceOwner(this);
    for (const owner of this.#pending) owner.bindCleanupGroup(this);
  }

  get cleanupResources(): readonly string[] | undefined {
    const resources = new Set<string>();
    for (const owner of this.#pending) {
      const labels = owner.cleanupResources;
      if (labels === undefined) return undefined;
      for (const label of labels) resources.add(label);
    }
    return [...resources];
  }

  get hasLiveError(): boolean {
    return this.#error.deref() !== undefined;
  }

  get cleanupReleased(): boolean {
    return this.#pending.size === 0;
  }

  ownerReleased(owner: AnalysisCleanupLease): void {
    this.#pending.delete(owner);
  }
}
