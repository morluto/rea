import {
  resolveJavaScriptSemanticPrecision,
  javaScriptSemanticPrecisionSchema,
} from "../../domain/javascript/javascriptSemanticPrecision.js";
import {
  javaScriptSemanticUnknownOmissionsSchema,
  javaScriptSemanticNodeSchema,
  javaScriptSemanticRelationSchema,
  javaScriptSemanticUnknownSchema,
  javaScriptSemanticFingerprintSchema,
  javaScriptSemanticEvidenceContextSchema,
} from "../../domain/javascript/javascriptSemanticGraphSchemas.js";
import { z } from "zod";
import { knownCoverageStatusSchema } from "../../domain/coverage.js";
import { digestSchema } from "../../domain/digests.js";
import type { JavaScriptStaticAnalysis } from "../../domain/javascript/javascriptStaticAnalysisTypes.js";
import { javaScriptRouteSourceFactsSchema } from "../../domain/javascript/javascriptRouteFacts.js";
import { javaScriptStaticCoverageSchema } from "../../domain/javascript/javascriptStaticCoverage.js";
import { JAVASCRIPT_AST_FINGERPRINT_ALGORITHM } from "../../domain/javascript/javascriptStaticAnalysisTypes.js";
import type {
  JavaScriptSemanticProperty,
  JavaScriptSemanticValue,
} from "../../domain/javascript/javascriptSemanticValueTypes.js";
import { javaScriptSemanticResourceLimitSchema } from "../../domain/javascript/javascriptSemanticValueTypes.js";

const range =
  javaScriptSemanticNodeSchema.shape.identity.shape.source_range.unwrap();
const count = z.int().nonnegative();
const strings = z.array(z.string());
const pathContext = z.enum(["module-specifier", "filesystem-expression"]);
const findingContext = {
  module_key: z.string().nullable(),
  module_runtime: z.string().optional(),
  location: range,
};
const sdkHttpMethodSchema = z.enum([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
  "OPTIONS",
]);
const sdkBindingEvidenceSchema = z.strictObject({
  state: z.enum(["observed", "inferred"]),
  basis: z.enum([
    "client-factory-binding",
    "imported-client-binding",
    "sdk-call-shape",
    "bundle-corroborated-receiver",
  ]),
  receiver: z.string().exactOptional(),
  import_specifier: z.string().exactOptional(),
  imported_name: z.string().exactOptional(),
  resolved_source: z.string().exactOptional(),
  origin_source: z.enum(["literal-factory", "bundle-literal", "unknown"]),
});
const sdkClientSummarySchema = z.strictObject({
  profile: z.string(),
  origins: strings,
  exported_clients: z.array(
    z.strictObject({
      export_name: z.string(),
      binding_id: z.string().exactOptional(),
      origin: z.string().nullable(),
      base_url: z.string().nullable().exactOptional(),
    }),
  ),
  reexported_clients: z
    .array(
      z.strictObject({
        export_name: z.string(),
        source_specifier: z.string(),
        source_name: z.string(),
      }),
    )
    .exactOptional(),
  local_exports: strings.exactOptional(),
  marker_export_candidates: strings.exactOptional(),
  wildcard_reexports: strings.exactOptional(),
  has_sdk_marker: z.boolean(),
});
const sdkDeferredCallSchema = z.strictObject({
  module_key: z.string().nullable(),
  module_runtime: z.string().exactOptional(),
  location: range,
  profile: z.string(),
  value: z.string(),
  mechanism: z.string(),
  method: sdkHttpMethodSchema.exactOptional(),
  target_name: z.string(),
  argument_keys: strings.exactOptional(),
  receiver: z.string().exactOptional(),
  import_specifier: z.string().exactOptional(),
  imported_name: z.string().exactOptional(),
});
const electronFindingContext = {
  ...findingContext,
  loader_authority: z.literal("candidate").exactOptional(),
};
const withRuntime = <
  Value extends {
    module_runtime?: string | undefined;
    resolution_basis?: "wrapper-substitution" | undefined;
  },
>(
  value: Value,
) => {
  const { module_runtime, resolution_basis, ...rest } = value;
  return {
    ...rest,
    ...(module_runtime === undefined ? {} : { module_runtime }),
    ...(resolution_basis === undefined ? {} : { resolution_basis }),
  };
};
const staticValue = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("literal"),
    value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
    expression: z.null(),
  }),
  z.strictObject({
    status: z.literal("dynamic"),
    value: z.null(),
    expression: z.string(),
  }),
]);
const nullHandler = { handler_kind: z.null(), handler_location: z.null() };
const missingHandler = {
  handler_kind: z.literal("missing"),
  handler_location: z.null(),
};
const locatedHandler = {
  handler_kind: z.enum([
    "inline-function",
    "identifier",
    "member-expression",
    "dynamic-expression",
  ]),
  handler_location: range,
  handler_source_sha256: digestSchema.exactOptional(),
};
const ipcReceiver = z
  .strictObject({
    kind: z.enum(["web-contents", "main-frame"]),
    owner_location: range,
  })
  .exactOptional();
const ipcChannel = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.union([
    z.strictObject({
      ...electronFindingContext,
      receiver: ipcReceiver,
      invocation_location: range.optional(),
      resolution_basis: z.literal("wrapper-substitution").optional(),
      ...shape,
      channel: z.string(),
      channel_expression: z.null(),
      channel_basis: z.literal("static-value").exactOptional(),
    }),
    z.strictObject({
      ...electronFindingContext,
      receiver: ipcReceiver,
      invocation_location: range.optional(),
      resolution_basis: z.literal("wrapper-substitution").optional(),
      invocation_channels: z.literal("literal").exactOptional(),
      guarded_invocation_channels: strings.exactOptional(),
      ...shape,
      channel: z.null(),
      channel_expression: z.string(),
    }),
  ]);
const ipc = z
  .union([
    ipcChannel({
      side: z.literal("renderer"),
      operation: z.enum(["send", "send-sync", "post-message", "send-to-host"]),
      mode: z.literal("send"),
      ...nullHandler,
    }),
    ipcChannel({
      side: z.literal("renderer"),
      operation: z.literal("invoke"),
      mode: z.literal("invoke"),
      ...nullHandler,
    }),
    ipcChannel({
      side: z.enum(["renderer", "main"]),
      operation: z.enum(["on", "once"]),
      mode: z.literal("listen"),
      ...missingHandler,
    }),
    ipcChannel({
      side: z.enum(["renderer", "main"]),
      operation: z.enum(["on", "once"]),
      mode: z.literal("listen"),
      ...locatedHandler,
    }),
    ipcChannel({
      side: z.literal("main"),
      operation: z.enum(["handle", "handle-once"]),
      mode: z.literal("handle"),
      ...missingHandler,
    }),
    ipcChannel({
      side: z.literal("main"),
      operation: z.enum(["handle", "handle-once"]),
      mode: z.literal("handle"),
      ...locatedHandler,
    }),
  ])
  .transform((value) => {
    const { module_runtime, resolution_basis, invocation_location, ...rest } =
      value;
    return {
      ...rest,
      ...(module_runtime === undefined ? {} : { module_runtime }),
      ...(resolution_basis === undefined ? {} : { resolution_basis }),
      ...(invocation_location === undefined ? {} : { invocation_location }),
    };
  });
const windowShape = {
  ...electronFindingContext,
  window_constructor: z
    .enum(["BaseWindow", "BrowserView", "WebContentsView"])
    .exactOptional(),
  options_status: z.enum(["object-literal", "dynamic", "missing"]),
  web_preferences_status: z.enum(["object-literal", "dynamic", "missing"]),
  web_preferences: z.array(
    z.strictObject({ name: z.string(), value: staticValue }),
  ),
  resolution_sources: z.array(range).exactOptional(),
};
const bridgeShape = {
  resolution_basis: z.literal("wrapper-substitution").optional(),
  ...electronFindingContext,
  world: z.enum(["main", "isolated"]),
  world_id: staticValue.nullable(),
  api_status: z.enum(["object-literal", "dynamic", "missing"]),
  members: strings,
  unknown_members: count,
};
const utilityShape = {
  ...electronFindingContext,
  service_name: z.string().nullable(),
};
const electron = z
  .strictObject({
    app_path_changes: z
      .array(z.strictObject(electronFindingContext).transform(withRuntime))
      .optional(),
    call_paths: z
      .array(
        z.strictObject({
          loader_authority: z.literal("candidate").exactOptional(),
          entry_kind: z.enum(["bridge-member", "ipc-handler"]),
          entry: z.string(),
          entry_path: strings.exactOptional(),
          channel: z.string().nullable(),
          terminal: z.string(),
          resolution: z.literal("candidate"),
          steps: z.array(
            z.strictObject({
              kind: z.enum([
                "exposure",
                "factory",
                "function",
                "call",
                "ipc",
                "terminal",
              ]),
              label: z.string(),
              location: range,
              module_key: z.string().nullable(),
              module_runtime: z.string().nullable(),
            }),
          ),
          conditions: z.array(
            z.strictObject({ expression: z.string(), location: range }),
          ),
        }),
      )
      .optional(),
    browser_windows: z.array(
      z.union([
        z
          .strictObject({
            ...windowShape,
            preload_path: z.string(),
            preload_resolution_context: pathContext,
          })
          .transform(withRuntime),
        z
          .strictObject({
            ...windowShape,
            preload_path: z.null(),
            preload_resolution_context: z.null(),
          })
          .transform(withRuntime),
      ]),
    ),
    context_bridge_apis: z.array(
      z.union([
        z
          .strictObject({
            ...bridgeShape,
            api_key: z.string(),
            api_key_expression: z.null(),
          })
          .transform(withRuntime),
        z
          .strictObject({
            ...bridgeShape,
            api_key: z.null(),
            api_key_expression: z.string(),
          })
          .transform(withRuntime),
        z
          .strictObject({
            ...bridgeShape,
            api_key: z.null(),
            api_key_expression: z.null(),
          })
          .transform(withRuntime),
      ]),
    ),
    ipc: z.array(ipc),
    sender_validations: z.array(
      z.strictObject({
        ...electronFindingContext,
        subject: z.enum([
          "sender-url",
          "sender-origin",
          "sender-frame",
          "sender-id",
          "frame-id",
          "process-id",
        ]),
        mechanism: z.string(),
        expected: staticValue,
        enforcement: z.literal("unknown"),
      }),
    ),
    utility_processes: z.array(
      z.union([
        z
          .strictObject({
            ...utilityShape,
            module_path: z.string(),
            module_resolution_context: pathContext,
            module_expression: z.null(),
          })
          .transform(withRuntime),
        z
          .strictObject({
            ...utilityShape,
            module_path: z.null(),
            module_resolution_context: z.null(),
            module_expression: z.string(),
          })
          .transform(withRuntime),
      ]),
    ),
    native_addon_bindings: z.array(
      z.strictObject({
        ...electronFindingContext,
        specifier: z.string(),
        binding_kind: z.enum(["import", "require", "re-export"]),
        module_kind: z.enum(["import", "require"]),
        members: strings,
        namespace_access: z.boolean().optional(),
        dynamic_member_access: z.boolean().optional(),
      }),
    ),
    dynamic_code: z
      .array(
        z
          .strictObject({
            ...findingContext,
            api: z.enum(["vm.Script", "vm.compileFunction"]),
            cached_data_status: z.enum(["declared", "absent", "unknown"]),
            cached_data: z.union([
              z.strictObject({
                source_path: z.string(),
                source_path_base: z
                  .enum(["source-directory", "literal-path"])
                  .optional(),
                source_resolution_context: z.enum([
                  "filesystem-expression",
                  "module-specifier",
                ]),
                source_expression: z.null(),
              }),
              z.strictObject({
                source_path: z.null(),
                source_resolution_context: z.null(),
                source_expression: z.string(),
              }),
            ]),
            source_text: staticValue,
          })
          .transform(withRuntime),
      )
      .optional(),
    protocols: z.array(
      z
        .strictObject({
          ...electronFindingContext,
          api: z.string(),
          role: z.enum([
            "os-default-client",
            "privileged-scheme",
            "handler",
            "interceptor",
          ]),
          scheme: staticValue,
          session: z.enum(["default-protocol", "default-session"]),
          enabled_privileges: strings.nullable(),
        })
        .transform(withRuntime),
    ),
  })
  .transform(({ call_paths, app_path_changes, dynamic_code, ...rest }) => ({
    ...rest,
    ...(app_path_changes === undefined ? {} : { app_path_changes }),
    ...(call_paths === undefined ? {} : { call_paths }),
    ...(dynamic_code === undefined ? {} : { dynamic_code }),
  }));
const referenceShape = {
  ...findingContext,
  operation: z.enum(["load", "resolve"]),
  resolution_base_path: z.string().exactOptional(),
  resolution_search_paths: z
    .enum(["source-file", "package-scope", "unknown"])
    .exactOptional(),
  loader_authority: z.literal("candidate").exactOptional(),
  // A `factory-loader` specifier is a recovered bundle module key rather than a
  // package specifier, so the loader identity travels with the reference.
  loader: z
    .enum(["commonjs-loader", "factory-loader", "create-require"])
    .exactOptional(),
  path_base: z.literal("source-directory").exactOptional(),
  kind: z.enum([
    "static-import",
    "dynamic-import",
    "require",
    "worker",
    "service-worker",
  ]),
};

/** Exact producer facts recoverable before a later semantic worker failure. */
export const javaScriptWorkerStaticAnalysisSchema = z
  .strictObject({
    parse_status: z.enum([...knownCoverageStatusSchema.options, "failed"]),
    analysis_coverage: javaScriptStaticCoverageSchema,
    routes: javaScriptRouteSourceFactsSchema.exactOptional(),
    parse_error_count: count,
    visited_ast_nodes: count,
    references: z.array(
      z.union([
        z
          .strictObject({
            ...referenceShape,
            specifier: z.string(),
            expression: z.null(),
          })
          .transform(withRuntime),
        z
          .strictObject({
            ...referenceShape,
            specifier: z.null(),
            expression: z.string(),
          })
          .transform(withRuntime),
      ]),
    ),
    endpoints: z.array(
      z.strictObject({
        ...findingContext,
        kind: z.enum(["route", "network"]),
        value: z.string(),
        mechanism: z.string(),
        interpretation: z.literal("candidate").exactOptional(),
        resolution: z.literal("partial").exactOptional(),
        method: sdkHttpMethodSchema.exactOptional(),
        sdk_profile: z.string().exactOptional(),
        target_name: z.string().exactOptional(),
        argument_keys: strings.exactOptional(),
        binding_evidence: sdkBindingEvidenceSchema.exactOptional(),
      }),
    ),
    storage: z.array(
      z.strictObject({
        ...findingContext,
        kind: z.enum([
          "local-storage",
          "session-storage",
          "indexed-db",
          "cache-storage",
          "sqlite",
        ]),
        interpretation: z.literal("candidate").exactOptional(),
        name: z.string().nullable(),
        mechanism: z.string(),
      }),
    ),
    bundler_registrations: z.array(
      z.strictObject({
        bundler: z.enum(["webpack", "rspack", "esbuild"]),
        runtime: z.string(),
        chunk_keys: strings,
        unknown_chunk_keys: count,
        runtime_require_name: z.string().nullable(),
        runtime_module_cache_status: z.enum(["observed", "not-observed"]),
        entry_module_keys: strings,
        unknown_entry_module_keys: count,
        async_chunk_keys: strings,
        unknown_async_chunk_keys: count,
        modules: z.array(
          z.strictObject({
            module_key: z.string(),
            factory_require_name: z.string().nullable(),
            source_sha256: digestSchema,
            exports: strings,
            location: range,
            structural_fingerprint_sha256: digestSchema,
            structural_fingerprint_algorithm: z.literal(
              JAVASCRIPT_AST_FINGERPRINT_ALGORITHM,
            ),
          }),
        ),
        location: range,
      }),
    ),
    role_paths: z.array(
      z.strictObject({
        ...findingContext,
        role: z.enum(["preload", "renderer"]),
        loader_authority: z.literal("candidate").exactOptional(),
        path: z.string(),
        path_base: z.literal("source-directory").exactOptional(),
        resolution_context: pathContext,
        mechanism: z.string(),
      }),
    ),
    source_map_urls: z.array(
      z.strictObject({ declared_url: z.string(), location: range }),
    ),
    vendors: strings,
    sdk_clients: z.array(sdkClientSummarySchema).exactOptional(),
    deferred_sdk_calls: z.array(sdkDeferredCallSchema).exactOptional(),
    electron,
    loaderCondition: z.string().min(1).exactOptional(),
    limitations: strings,
  })
  .transform((analysis) => ({
    ...analysis,
    endpoints: analysis.endpoints.map(withRuntime),
    storage: analysis.storage.map(withRuntime),
    role_paths: analysis.role_paths.map(withRuntime),
    electron: {
      ...analysis.electron,
      sender_validations: analysis.electron.sender_validations.map(withRuntime),
      native_addon_bindings: analysis.electron.native_addon_bindings.map(
        (value) => {
          const { namespace_access, dynamic_member_access, ...rest } =
            withRuntime(value);
          return {
            ...rest,
            ...(namespace_access === undefined ? {} : { namespace_access }),
            ...(dynamic_member_access === undefined
              ? {}
              : { dynamic_member_access }),
          };
        },
      ),
    },
  })) satisfies z.ZodType<JavaScriptStaticAnalysis>;

const primitive = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const property: z.ZodType<JavaScriptSemanticProperty> = z.lazy(() =>
  z.strictObject({
    name: z.string(),
    value: semanticValue,
    presence: z.enum(["present", "absent", "unknown-coverage"]),
  }),
);
const semanticValue: z.ZodType<JavaScriptSemanticValue> = z.lazy(() =>
  z
    .discriminatedUnion("status", [
      z.strictObject({ status: z.literal("literal"), value: primitive }),
      z.strictObject({
        status: z.literal("union"),
        values: z.array(primitive),
      }),
      z.discriminatedUnion("unknownProperties", [
        z.strictObject({
          status: z.literal("object"),
          properties: z.array(property),
          unknownProperties: z.literal(false),
          omittedProperties: z.literal(0),
        }),
        z.strictObject({
          status: z.literal("object"),
          properties: z.array(property),
          unknownProperties: z.literal(true),
          omittedProperties: count.nullable(),
        }),
      ]),
      z.discriminatedUnion("unknownItems", [
        z.strictObject({
          status: z.literal("array"),
          items: z.array(property),
          unknownItems: z.literal(false),
          omittedItems: z.literal(0),
        }),
        z.strictObject({
          status: z.literal("array"),
          items: z.array(property),
          unknownItems: z.literal(true),
          omittedItems: count.nullable(),
        }),
      ]),
      z.strictObject({
        status: z.enum(["unknown", "ambiguous", "cycle"]),
        reason: z.string(),
        resourceLimit: javaScriptSemanticResourceLimitSchema.optional(),
      }),
    ])
    .transform((value) => {
      if (
        value.status === "literal" ||
        value.status === "union" ||
        value.status === "object" ||
        value.status === "array"
      )
        return value;
      const { resourceLimit: limit, ...rest } = value;
      return {
        ...rest,
        ...(limit === undefined ? {} : { resourceLimit: limit }),
      };
    }),
);
const origin = z
  .strictObject({
    loaderAuthority: z.literal("candidate").optional(),
    specifier: z.string(),
    importedPath: strings,
    resolutionMode: z
      .enum(["import", "require", "compiler-dependent"])
      .optional(),
  })
  .transform(({ resolutionMode, loaderAuthority, ...rest }) => ({
    ...rest,
    ...(resolutionMode === undefined ? {} : { resolutionMode }),
    ...(loaderAuthority === undefined ? {} : { loaderAuthority }),
  }));
const provenOrigin = origin.refine(
  (value) => value.loaderAuthority !== "candidate",
  "Candidate loader authority cannot establish exact module provenance.",
);
const provenance = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("module"),
    origins: z.tuple([provenOrigin]),
    reason: z.null(),
  }),
  z.strictObject({
    status: z.literal("local"),
    origins: z.tuple([]),
    reason: z.null(),
  }),
  z.strictObject({
    status: z.literal("ambiguous"),
    origins: z.array(origin),
    reason: z.string(),
  }),
  z.strictObject({
    status: z.enum(["unknown", "cycle"]),
    origins: z.tuple([]),
    reason: z.string(),
  }),
]);
const coverage = z
  .discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("complete"),
      omittedCount: z.literal(0),
      resourceLimits: z.array(javaScriptSemanticResourceLimitSchema).optional(),
      precision: javaScriptSemanticPrecisionSchema
        .transform((value) => resolveJavaScriptSemanticPrecision(value))
        .exactOptional(),
      widenedReturnedReferences: z.array(range).optional(),
    }),
    z.strictObject({
      status: z.literal("partial"),
      omittedCount: z.union([z.literal(0), z.null()]),
      resourceLimits: z.array(javaScriptSemanticResourceLimitSchema).optional(),
      precision: javaScriptSemanticPrecisionSchema
        .transform((value) => resolveJavaScriptSemanticPrecision(value))
        .exactOptional(),
      widenedReturnedReferences: z.array(range).optional(),
    }),
    z.strictObject({
      status: z.literal("failed"),
      omittedCount: z.null(),
      resourceLimits: z.array(javaScriptSemanticResourceLimitSchema).optional(),
      precision: javaScriptSemanticPrecisionSchema
        .transform((value) => resolveJavaScriptSemanticPrecision(value))
        .exactOptional(),
      widenedReturnedReferences: z.array(range).optional(),
    }),
  ])
  .transform((value) => {
    const { resourceLimits, widenedReturnedReferences, ...rest } = value;
    return {
      ...rest,
      ...(resourceLimits === undefined ? {} : { resourceLimits }),
      ...(widenedReturnedReferences === undefined
        ? {}
        : { widenedReturnedReferences }),
    };
  });
const moduleLink = z
  .strictObject({
    loaderAuthority: z.literal("candidate").optional(),
    resolutionMode: z
      .enum(["import", "require", "compiler-dependent"])
      .optional(),
    kind: z.enum([
      "import",
      "type-import",
      "require",
      "export",
      "re-export",
      "commonjs-export",
    ]),
    specifier: z.string().nullable(),
    importedName: z.string().nullable(),
    localName: z.string().nullable(),
    exportedName: z.string().nullable(),
    callableId: z.string().nullable(),
    location: range,
  })
  .transform(({ resolutionMode, loaderAuthority, ...rest }) => ({
    ...rest,
    ...(resolutionMode === undefined ? {} : { resolutionMode }),
    ...(loaderAuthority === undefined ? {} : { loaderAuthority }),
  }));
const definitionKind = z.enum([
  "import",
  "variable",
  "parameter",
  "function",
  "class",
  "catch",
  "assignment",
]);
const scope = z
  .strictObject({
    scopeId: z.string(),
    parentScopeId: z.string().nullable(),
    namespaceExportScopeId: z.string().optional(),
    kind: z.enum([
      "program",
      "function",
      "block",
      "static-block",
      "class",
      "catch",
      "namespace",
    ]),
    location: range,
    bindingsComplete: z.boolean(),
    bindingIds: strings,
  })
  .transform(({ namespaceExportScopeId, ...rest }) => ({
    ...rest,
    ...(namespaceExportScopeId === undefined ? {} : { namespaceExportScopeId }),
  }));
const binding = z
  .strictObject({
    bindingId: z.string(),
    scopeId: z.string(),
    name: z.string(),
    kind: definitionKind,
    mutable: z.boolean(),
    definitions: z.array(
      z.strictObject({ kind: definitionKind, location: range }),
    ),
    value: semanticValue,
    initializerValue: semanticValue.optional(),
    provenance,
  })
  .transform(({ initializerValue, ...rest }) => ({
    ...rest,
    ...(initializerValue === undefined ? {} : { initializerValue }),
  }));
const callable = z.strictObject({
  callableId: z.string(),
  kind: z.enum(["function", "class", "method"]),
  name: z.string().nullable(),
  containerScopeId: z.string(),
  bodyScopeId: z.string().nullable(),
  location: range,
  computedKeyLocation: range.nullable(),
  returnSites: z.array(
    z.strictObject({
      returnSiteId: z.string(),
      location: range,
      identityReferenceLocation: range.nullable(),
      valueExpressionLocation: range.nullable(),
      value: semanticValue,
    }),
  ),
  returnCoverage: z.strictObject({
    retainedCount: count,
    status: knownCoverageStatusSchema,
    omittedCount: z.union([z.literal(0), z.null()]),
  }),
});

/** Validate each transferred graph fact independently of its emitting realm. */
export const javaScriptWorkerGraphRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("evidence-context"),
    value: javaScriptSemanticEvidenceContextSchema,
  }),
  z.strictObject({
    kind: z.literal("node"),
    value: javaScriptSemanticNodeSchema,
  }),
  z.strictObject({
    kind: z.literal("relation"),
    value: javaScriptSemanticRelationSchema,
  }),
  z.strictObject({
    kind: z.literal("unknown"),
    value: javaScriptSemanticUnknownSchema,
    occurrences: z.int().min(2).exactOptional(),
  }),
  z.strictObject({
    kind: z.literal("fingerprint"),
    value: javaScriptSemanticFingerprintSchema,
  }),
]);

/** Portable per-file header, before any graph binding or immutable proof. */
export const javaScriptWorkerProjectionHeaderSchema = z.strictObject({
  omittedUnknownOccurrences:
    javaScriptSemanticUnknownOmissionsSchema.exactOptional(),
  roots: z.array(javaScriptSemanticNodeSchema.shape.node_id),
  nodesTruncated: z.boolean(),
});

/** Module facts are transferred individually to avoid a whole-IR JSON string. */
export const javaScriptWorkerModuleRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("scope"), value: scope }),
  z.strictObject({ kind: z.literal("binding"), value: binding }),
  z.strictObject({ kind: z.literal("callable"), value: callable }),
  z.strictObject({ kind: z.literal("module-link"), value: moduleLink }),
]);

/** Coverage and limitations are independent of module collection sizes. */
export const javaScriptWorkerModuleHeaderSchema = z.strictObject({
  coverage,
  limitations: strings,
});
