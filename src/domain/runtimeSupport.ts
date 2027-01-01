import { satisfies } from "semver";

import {
  type JavaScriptRuntime,
  SUPPORTED_NODE_VERSION_RANGE,
} from "./runtimeVersion.js";

export const supportsNodeVersion = (version: string): boolean =>
  satisfies(version, SUPPORTED_NODE_VERSION_RANGE);

export const supportsJavaScriptRuntime = (
  runtime: JavaScriptRuntime,
): boolean =>
  supportsNodeVersion(
    runtime.id === "node" ? runtime.version : runtime.nodeCompatibilityVersion,
  );
