import { z } from "zod";

import { javascriptSourceMapReferenceSchema } from "./javascriptSourceMapPaths.js";
import {
  applicationCoverageSchema,
  applicationGraphEvidenceSchema,
  applicationNodeIdentitySchema,
} from "./javascriptApplicationEvidenceSchemas.js";
import { jsonValueSchema } from "../jsonValue.js";
import { prefixedDigestSchema } from "../digests.js";
import { nonEmptyTextSchema } from "../textSchemas.js";

export const IPC_COVERAGE_LIMITED_PAIRING_BASIS =
  "observed-literal-channel-incomplete-coverage";

export const JAVASCRIPT_APPLICATION_NODE_KINDS = [
  "package",
  "installer",
  "artifact",
  "asar-entry",
  "electron-main",
  "electron-preload",
  "electron-renderer",
  "electron-utility",
  "javascript-asset",
  "javascript-chunk",
  "javascript-module",
  "javascript-expression",
  "source-map",
  "source-module",
  "browser-window",
  "frame",
  "target",
  "context-bridge-api",
  "ipc-channel",
  "ipc-handler",
  "url-scheme",
  "native-bridge-operation",
  "worker",
  "service-worker",
  "worklet",
  "endpoint",
  "storage",
  "native-addon",
  "native-export",
  "managed-assembly",
  "managed-module",
  "managed-type",
  "managed-method",
  "managed-field",
  "managed-pinvoke-import",
  "managed-native-implementation",
  "runtime-script-instance",
  "unknown",
] as const;

const applicationNodeKindSchema = z.enum(JAVASCRIPT_APPLICATION_NODE_KINDS);

export const JAVASCRIPT_APPLICATION_RELATIONS = [
  "contains",
  "loads",
  "imports",
  "maps_to",
  "exposes",
  "sends",
  "invokes",
  "handles",
  "calls",
  "accesses",
  "persists_to",
  "observed_as",
  "changed_from",
] as const;

const applicationRelationSchema = z.enum(JAVASCRIPT_APPLICATION_RELATIONS);

const applicationPropertiesSchema = z.record(
  z.string().min(1),
  jsonValueSchema,
);

const applicationNodeObservationBaseSchema = z.strictObject({
  label: z.string().min(1).nullable(),
  source_map_reference: javascriptSourceMapReferenceSchema.nullable(),
  properties: applicationPropertiesSchema,
  evidence: applicationGraphEvidenceSchema,
});

const applicationNodeObservationInputSchema =
  applicationNodeObservationBaseSchema.extend({
    source_map_reference: javascriptSourceMapReferenceSchema
      .nullable()
      .default(null),
  });

export const applicationNodeObservationSchema =
  applicationNodeObservationBaseSchema.extend({
    observation_id: prefixedDigestSchema("jag_observation"),
    identifier_strategy: z.strictObject({
      strategy: z.literal("semantic-content-sha256"),
      stability: z.literal("observation-exact"),
    }),
  });

export const applicationNodeInputSchema = z.strictObject({
  kind: applicationNodeKindSchema,
  identity: applicationNodeIdentitySchema,
  observations: z.array(applicationNodeObservationInputSchema).min(1),
});

export const applicationNodeSchema = z.strictObject({
  node_id: prefixedDigestSchema("jag_node"),
  kind: applicationNodeKindSchema,
  identity: applicationNodeIdentitySchema,
  observations: z.array(applicationNodeObservationSchema).min(1),
});

export const applicationEdgeInputSchema = z.strictObject({
  source_node_id: prefixedDigestSchema("jag_node"),
  target_node_id: prefixedDigestSchema("jag_node"),
  relation: applicationRelationSchema,
  properties: applicationPropertiesSchema,
  evidence: applicationGraphEvidenceSchema,
});

export const applicationEdgeSchema = applicationEdgeInputSchema.extend({
  edge_id: prefixedDigestSchema("jag_edge"),
  identifier_strategy: z.strictObject({
    strategy: z.literal("semantic-content-sha256"),
    stability: z.literal("relationship-exact"),
  }),
});

export const javascriptApplicationGraphInputSchema = z.strictObject({
  schema: z.literal("JavaScriptApplicationGraph"),
  root_node_ids: z.array(prefixedDigestSchema("jag_node")).min(1),
  nodes: z.array(applicationNodeSchema).min(1),
  edges: z.array(applicationEdgeSchema),
  coverage: applicationCoverageSchema,
  limitations: z.array(nonEmptyTextSchema),
});

export const javascriptApplicationGraphRecordSchema =
  javascriptApplicationGraphInputSchema.extend({
    graph_id: prefixedDigestSchema("jag"),
  });

export type ApplicationNode = z.infer<typeof applicationNodeSchema>;
export type ApplicationEdge = z.infer<typeof applicationEdgeSchema>;
export type JavaScriptApplicationGraphInput = z.infer<
  typeof javascriptApplicationGraphInputSchema
>;
