import type { ArtifactResourceScope } from "../resources/index.js";

const closers = new Map<string, () => Promise<void>>();

export const ownCliProcessResource = (
  name: string,
  close: () => Promise<void>,
): void => {
  if (!closers.has(name)) closers.set(name, close);
};

const throwCleanupFailures = (failures: unknown[], message: string): void => {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, message);
};

export const registerCliScopeCleanup = (
  name: string,
  failureMessage: string,
) => {
  const scopes = new Set<ArtifactResourceScope>();
  ownCliProcessResource(name, async () => {
    const failures: unknown[] = [];
    for (const scope of scopes) {
      try {
        await scope.close();
        scopes.delete(scope);
      } catch (cause: unknown) {
        failures.push(cause);
      }
    }
    throwCleanupFailures(failures, failureMessage);
  });
  return (scope: ArtifactResourceScope): void => {
    scopes.add(scope);
  };
};

const settleCliResources = async (
  owners: readonly (() => Promise<void>)[],
): Promise<void> => {
  const results = await Promise.allSettled(
    owners.map((close) => Promise.resolve().then(close)),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  throwCleanupFailures(failures, "CLI resource cleanup failed");
};

export const closeCliResources = (): Promise<void> =>
  settleCliResources([...closers.values()]);

export const createCliResourceCloser = (
  ...owners: readonly (() => Promise<void>)[]
): (() => Promise<void>) => {
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= settleCliResources(owners).finally(() => {
      closing = undefined;
    });
    return closing;
  };
};
