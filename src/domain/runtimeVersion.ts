import { satisfies } from "semver";

export const SUPPORTED_NODE_VERSION_RANGE = "^22.23.4 || ^24.22.1 || >=26.12.1";

export const SUPPORTED_NODE_VERSION_PROSE =
  "Node.js 22.x (>=22.23.4), 24.x (>=24.22.1), or 26.12.1+";

export const supportsNodeVersion = (version: string): boolean =>
  satisfies(version, SUPPORTED_NODE_VERSION_RANGE);

export type JavaScriptRuntime =
  | { readonly id: "node"; readonly version: string }
  | {
      readonly id: "bun";
      readonly version: string;
      readonly nodeCompatibilityVersion: string;
    };

export const reportedRuntimeVersion = (runtime: JavaScriptRuntime) => {
  const { id, version } = runtime;
  if (id === "node") return { id, version } as const;
  return {
    id,
    version,
    node_compatibility_version: runtime.nodeCompatibilityVersion,
  } as const;
};

export const javaScriptRuntime = (versions: {
  readonly node: string;
  readonly bun?: string | undefined;
}): JavaScriptRuntime =>
  versions.bun === undefined
    ? { id: "node", version: versions.node }
    : {
        id: "bun",
        version: versions.bun,
        nodeCompatibilityVersion: versions.node,
      };

export const supportsJavaScriptRuntime = (
  runtime: JavaScriptRuntime,
): boolean =>
  supportsNodeVersion(
    runtime.id === "node" ? runtime.version : runtime.nodeCompatibilityVersion,
  );
