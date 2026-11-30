import { realpathSync, statSync } from "node:fs";
import { dirname, basename, resolve } from "node:path";

import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { fileURLToPath } from "node:url";

import {
  javaScriptRuntime,
  type JavaScriptRuntime,
} from "../domain/runtimeVersion.js";
import { normalizeEntrypointPath } from "./CurrentEntrypointPath.js";

import type { createCatalogIdentity } from "../contracts/catalog/catalogIdentity.js";
import { PRODUCT_IDENTITY, SDK_IDENTITY } from "../identity.js";

/** Optional observations supplied by a client comparing its expected server. */
export interface ExpectedServerIdentity {
  readonly package_version?: string;
  readonly catalog_digest?: string;
  readonly server_path?: string;
}

export interface ConnectedClientIdentity {
  readonly name: string;
  readonly version: string;
}

/** The package root above `src/`, `dist/` or `dist/src/`, found from this module's `config/` folder. */
const packageRoot = (): string => {
  const sourceRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  return basename(sourceRoot) === "src" &&
    basename(dirname(sourceRoot)) === "dist"
    ? resolve(sourceRoot, "../..")
    : resolve(sourceRoot, "..");
};

const compareServerPaths = (
  expected: string,
  observed: string,
  runtime: JavaScriptRuntime["id"],
  platform: NodeJS.Platform,
): "aligned" | "mismatch" | "unknown" => {
  // Select the registered script the way this runtime does: Node resolves it
  // lexically, while Bun follows native traversal through a symlink before `..`.
  const script = normalizeEntrypointPath(expected, runtime) ?? expected;
  if (script === observed) return "aligned";
  try {
    // Windows identity comes from the native realpath, matching registration
    // identity: case, separators, 8.3 names, and junctions to the same file
    // canonicalize to one path, while a different file stays a mismatch.
    // Like the POSIX stat below, this inspects a caller-selected filesystem
    // path and preserves the shared Windows path contract.
    if (platform === "win32")
      return realpathSync.native(script) === realpathSync.native(observed)
        ? "aligned"
        : "mismatch";
    const selected = statSync(script, { bigint: true });
    const running = statSync(observed, { bigint: true });
    return selected.dev === running.dev && selected.ino === running.ino
      ? "aligned"
      : "mismatch";
  } catch {
    return "unknown";
  }
};

/** Build one runtime identity without claiming alignment from absent observations. */
export const createServerIdentity = (input: {
  readonly startedAt: string;
  readonly commandPath: string | undefined;
  readonly expected?: ExpectedServerIdentity;
  readonly client?: ConnectedClientIdentity;
  readonly protocolVersion?: string | undefined;
  readonly catalog: ReturnType<typeof createCatalogIdentity>;
  /** The runtime that selected `commandPath`; defaults to the current one. */
  readonly runtime?: JavaScriptRuntime["id"];
  /** The platform whose path identity rules apply; defaults to this host. */
  readonly platform?: NodeJS.Platform;
}) => {
  const catalog = input.catalog;
  const serverPath = input.commandPath || undefined;
  const pathComparison =
    input.expected?.server_path === undefined || serverPath === undefined
      ? "unknown"
      : compareServerPaths(
          input.expected.server_path,
          serverPath,
          input.runtime ?? javaScriptRuntime(process.versions).id,
          input.platform ?? HOST_PLATFORM.platform,
        );
  const reasons: string[] = [];
  if (
    input.expected?.package_version !== undefined &&
    input.expected.package_version !== PRODUCT_IDENTITY.packageVersion
  )
    reasons.push("package_version_mismatch");
  if (
    input.expected?.catalog_digest !== undefined &&
    input.expected.catalog_digest !== catalog.digests.combined_sha256
  )
    reasons.push("catalog_digest_mismatch");
  if (pathComparison === "mismatch") reasons.push("registration_path_mismatch");
  const observedExpectation =
    input.expected !== undefined &&
    Object.values(input.expected).some((value) => value !== undefined);
  const pathComparable =
    input.expected?.server_path === undefined || pathComparison !== "unknown";
  return {
    package: {
      name: PRODUCT_IDENTITY.packageName,
      version: PRODUCT_IDENTITY.packageVersion,
      root_path: packageRoot(),
      build_commit: process.env.REA_BUILD_COMMIT ?? null,
    },
    server: {
      name: PRODUCT_IDENTITY.mcpServerKey,
      version: PRODUCT_IDENTITY.packageVersion,
      started_at: input.startedAt,
      command_path: serverPath ?? null,
    },
    sdk: SDK_IDENTITY,
    negotiated_protocol_version: input.protocolVersion ?? null,
    client:
      input.client === undefined
        ? null
        : { name: input.client.name, version: input.client.version },
    skill: {
      name: PRODUCT_IDENTITY.skillName,
      expected_version: PRODUCT_IDENTITY.skillVersion,
    },
    catalog: {
      counts: catalog.counts,
      digests: catalog.digests,
    },
    protocol_features: {
      progress: true,
      cancellation: true,
      elicitation: false,
    },
    alignment: {
      state:
        reasons.length > 0
          ? "mcp_server_restart_required"
          : observedExpectation && pathComparable
            ? "aligned"
            : "unknown",
      reasons,
      remediation:
        reasons.length > 0
          ? "Restart the registered MCP server/client, then compare identity again."
          : observedExpectation && pathComparable
            ? null
            : input.expected?.server_path !== undefined &&
                serverPath === undefined
              ? "The server entrypoint path is unavailable, so registration identity cannot be compared."
              : input.expected?.server_path !== undefined &&
                  pathComparison === "unknown"
                ? "The expected or running server entrypoint could not be inspected, so registration identity cannot be compared."
                : "Supply expected package, catalog, or registration identity to compare the live server.",
    },
  } as const;
};
