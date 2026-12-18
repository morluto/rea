import { z } from "zod";

import {
  javaScriptRuntime,
  reportedRuntimeVersion,
  SUPPORTED_BUN_NODE_COMPATIBILITY_RANGE,
  SUPPORTED_NODE_VERSION_RANGE,
  supportsJavaScriptRuntime,
} from "./runtimeVersion.js";

export const versionReportSchema = z.strictObject({
  name: z.string(),
  version: z.string(),
  runtime: z.discriminatedUnion("id", [
    z.strictObject({ id: z.literal("node"), version: z.string() }),
    z.strictObject({
      id: z.literal("bun"),
      version: z.string(),
      node_compatibility_version: z.string(),
    }),
  ]),
  platform: z.string(),
  architecture: z.string(),
  supported_runtime: z.strictObject({
    range: z.string(),
    satisfied: z.boolean(),
  }),
});

export type VersionReport = z.infer<typeof versionReportSchema>;

export interface VersionReportHost {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly versions: { readonly node: string; readonly bun?: string };
  readonly platform: string;
  readonly architecture: string;
}

export const versionReport = (host: VersionReportHost): VersionReport => {
  const runtime = javaScriptRuntime(host.versions);
  return {
    name: host.packageName,
    version: host.packageVersion,
    runtime: reportedRuntimeVersion(runtime),
    platform: host.platform,
    architecture: host.architecture,
    supported_runtime: {
      range:
        runtime.id === "bun"
          ? SUPPORTED_BUN_NODE_COMPATIBILITY_RANGE
          : SUPPORTED_NODE_VERSION_RANGE,
      satisfied: supportsJavaScriptRuntime(runtime),
    },
  };
};
