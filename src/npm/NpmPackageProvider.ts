import { NPM_PACKAGE_PROVIDER_IDENTITY } from "./NpmPackageProviderIdentity.js";
import {
  ArtifactResourceScope,
  closeArtifactScope,
  withStableArtifactHandle,
} from "../resources/index.js";
import {
  NPM_PACKAGE_BUDGETS,
  NPM_PACKAGE_FORMAT,
  npmPackageBudgetLimit,
  type InspectNpmPackageInput,
  type NpmPackageBudget,
} from "../domain/npm/npmPackage.js";
import {
  isParseLimit,
  parseLimitConstraint,
} from "../domain/parseFailureAnalysisError.js";
import { err, ok } from "../domain/result.js";
import { projectOfflineArtifactFailure } from "../providers/classifyProviderFailure.js";
import { artifactFileSizeConstraintFor } from "../providers/offlineArtifactFailure.js";
import {
  NPM_PACKAGE_PREFIX_BYTES,
  parseNpmPackage,
} from "./NpmPackageParser.js";

const OPERATION = "inspect_npm_package";

const isNpmPackageBudget = (name: string): name is NpmPackageBudget =>
  Object.hasOwn(NPM_PACKAGE_BUDGETS, name);

const npmPackageFailure = (
  cause: unknown,
  input: InspectNpmPackageInput,
  identity?: { readonly sha256: string; readonly bytes: number },
) =>
  projectOfflineArtifactFailure(
    cause,
    {
      providerId: NPM_PACKAGE_PROVIDER_IDENTITY.id,
      operation: OPERATION,
      path: input.path,
      description: "npm package tarball",
      recognise: (failure) => {
        if (!isParseLimit(failure, NPM_PACKAGE_FORMAT)) return undefined;
        const { name, maximum, required } = failure.failure.limit;
        return parseLimitConstraint(
          OPERATION,
          name === "max_entries" ? "capacity" : "memory",
          failure,
          {
            path: input.path,
            retryable: false,
            ...(isNpmPackageBudget(name)
              ? { limit: npmPackageBudgetLimit(name, maximum, required) }
              : { limit: undefined }),
          },
        );
      },
      fileSize: artifactFileSizeConstraintFor(
        OPERATION,
        NPM_PACKAGE_FORMAT,
        () => npmPackageBudgetLimit("max_file_bytes", input.max_file_bytes),
      ),
    },
    identity,
  );

export class NpmPackageProvider {
  readonly identity = NPM_PACKAGE_PROVIDER_IDENTITY;
  readonly #resources = new ArtifactResourceScope();

  close(): Promise<void> {
    return closeArtifactScope(
      this.#resources,
      NPM_PACKAGE_PROVIDER_IDENTITY,
      OPERATION,
    );
  }

  async inspect(
    input: InspectNpmPackageInput,
    options?: { readonly signal?: AbortSignal },
  ) {
    const signal = options?.signal;
    let identity:
      | { readonly sha256: string; readonly bytes: number }
      | undefined;
    try {
      return await this.#resources.run(
        async () =>
          withStableArtifactHandle(
            input.path,
            input.max_file_bytes,
            {
              retainBytes: () => NPM_PACKAGE_PREFIX_BYTES,
              signal,
              resourceScope: this.#resources,
              onIdentity: (verified) => {
                identity = verified;
              },
            },
            async ({ prefix, size, sha256, readRange }) =>
              ok(
                await parseNpmPackage(
                  { prefix, size, readRange },
                  { path: input.path, sha256, bytes: size },
                  input,
                  signal,
                ),
              ),
          ),
        signal,
      );
    } catch (cause) {
      return err(npmPackageFailure(cause, input, identity));
    }
  }
}
