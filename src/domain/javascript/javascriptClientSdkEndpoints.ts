import { posix } from "node:path";

import { compositeKey } from "../unicodeCodePointOrder.js";

import type { JavaScriptBindingIndex } from "./javascriptSemanticState.js";
import type {
  JavaScriptClientSdkEndpoint,
  JavaScriptClientSdkScan,
  JavaScriptSdkBindingEvidence,
  JavaScriptSdkClientSummary,
  JavaScriptSdkDeferredCall,
  JavaScriptSdkHttpMethod,
} from "./javascriptClientSdkTypes.js";
import {
  createSupabaseSdkScan,
  supabaseSdkEndpointUrl,
} from "./javascriptSupabaseSdkProfile.js";

/**
 * Create the provider-neutral client SDK call-shape scanner for one source.
 * Additional SDK profiles register here and share the same endpoint contract.
 */
export const createJavaScriptClientSdkScan = (
  source: string,
  index: JavaScriptBindingIndex,
): JavaScriptClientSdkScan => {
  const scans: readonly JavaScriptClientSdkScan[] = [
    createSupabaseSdkScan(source, index),
  ];
  return {
    inspect: (node) => {
      for (const scan of scans) scan.inspect(node);
    },
    finish: () => {
      const endpoints: JavaScriptClientSdkEndpoint[] = [];
      const clientSummaries: JavaScriptSdkClientSummary[] = [];
      const deferredCalls: JavaScriptSdkDeferredCall[] = [];
      for (const scan of scans) {
        const result = scan.finish();
        endpoints.push(...result.endpoints);
        clientSummaries.push(...result.clientSummaries);
        deferredCalls.push(...result.deferredCalls);
      }
      return { endpoints, clientSummaries, deferredCalls };
    },
  };
};

/** One endpoint shape enriched across chunks/scripts in a bundle. */
export interface BundleSdkEndpointLike {
  readonly value: string;
  readonly mechanism: string;
  readonly resolution?: "partial";
  readonly sdk_profile?: string;
  readonly method?: JavaScriptSdkHttpMethod;
  readonly target_name?: string;
  readonly argument_keys?: readonly string[];
  readonly binding_evidence?: JavaScriptSdkBindingEvidence;
}

/** Per-file or per-script input to bundle-wide client SDK resolution. */
export interface BundleSdkUnitInput<Endpoint extends BundleSdkEndpointLike> {
  readonly id: string;
  /** Optional script URL when `id` is an opaque script key (e.g. web bundle analysis). */
  readonly url?: string;
  readonly endpoints: readonly Endpoint[];
  readonly sdkClients: readonly JavaScriptSdkClientSummary[];
  readonly deferredCalls: readonly JavaScriptSdkDeferredCall[];
}

/** Resolved cross-chunk endpoints for one file/script unit. */
export interface BundleSdkUnitOutput<Endpoint extends BundleSdkEndpointLike> {
  readonly id: string;
  readonly endpoints: readonly Endpoint[];
  readonly promotedCalls: readonly (JavaScriptSdkDeferredCall & {
    readonly resolvedValue: string;
    readonly binding_evidence: JavaScriptSdkBindingEvidence;
  })[];
}

const resolveRelativeUnitId = (
  fromId: string,
  fromUrl: string | undefined,
  specifier: string,
  knownIds: ReadonlySet<string>,
  idsByUrl: ReadonlyMap<string, string>,
): string | undefined => {
  if (!specifier.startsWith(".") && !specifier.startsWith("/"))
    return undefined;
  const baseUrl =
    fromUrl !== undefined && /^https?:\/\//iu.test(fromUrl)
      ? fromUrl
      : /^https?:\/\//iu.test(fromId)
        ? fromId
        : undefined;
  if (baseUrl !== undefined) {
    try {
      const resolved = new URL(specifier, baseUrl).href;
      if (knownIds.has(resolved)) return resolved;
      const byUrl = idsByUrl.get(resolved);
      if (byUrl !== undefined) return byUrl;
    } catch {
      return undefined;
    }
    return undefined;
  }
  if (!specifier.startsWith(".")) return undefined;
  const base = posix.dirname(fromId);
  const candidate = posix.normalize(posix.join(base, specifier));
  if (knownIds.has(candidate)) return candidate;
  for (const ext of [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]) {
    if (knownIds.has(`${candidate}${ext}`)) return `${candidate}${ext}`;
    if (knownIds.has(posix.join(candidate, `index${ext}`)))
      return posix.join(candidate, `index${ext}`);
  }
  return undefined;
};

/**
 * Resolve cross-chunk SDK client exports, bundle-wide literal origins, and
 * deferred calls across all analyzed files or scripts in a bundle.
 */
export const resolveBundleClientSdkFindings = <
  Endpoint extends BundleSdkEndpointLike,
>(
  units: readonly BundleSdkUnitInput<Endpoint>[],
): readonly BundleSdkUnitOutput<Endpoint>[] => {
  const knownIds = new Set(units.map((unit) => unit.id));
  const idsByUrl = new Map<string, string>();
  const urlById = new Map<string, string>();
  for (const unit of units) {
    if (unit.url !== undefined && unit.url.length > 0) {
      if (!idsByUrl.has(unit.url)) idsByUrl.set(unit.url, unit.id);
      urlById.set(unit.id, unit.url);
    }
  }
  const originsByProfile = new Map<string, Set<string>>();
  const markersByUnitProfile = new Map<string, Set<string>>();
  const exportedByUnit = new Map<
    string,
    Map<
      string,
      Map<
        string,
        {
          readonly origin: string | null;
          readonly base_url: string | null;
          readonly bindingId: string;
        }
      >
    >
  >();
  const reexportedByUnit = new Map<
    string,
    Map<
      string,
      Map<
        string,
        { readonly source_specifier: string; readonly source_name: string }
      >
    >
  >();
  const localExportsByUnit = new Map<
    string,
    Map<string, ReadonlyMap<string, boolean>>
  >();
  const wildcardsByUnit = new Map<string, Map<string, readonly string[]>>();

  for (const unit of units) {
    for (const summary of unit.sdkClients) {
      if (summary.has_sdk_marker) {
        let marked = markersByUnitProfile.get(unit.id);
        if (marked === undefined) {
          marked = new Set();
          markersByUnitProfile.set(unit.id, marked);
        }
        marked.add(summary.profile);
      }
      let origins = originsByProfile.get(summary.profile);
      if (origins === undefined) {
        origins = new Set<string>();
        originsByProfile.set(summary.profile, origins);
      }
      for (const origin of summary.origins) origins.add(origin);
      if (summary.exported_clients.length > 0) {
        let byProfile = exportedByUnit.get(unit.id);
        if (byProfile === undefined) {
          byProfile = new Map();
          exportedByUnit.set(unit.id, byProfile);
        }
        let exportsMap = byProfile.get(summary.profile);
        if (exportsMap === undefined) {
          exportsMap = new Map();
          byProfile.set(summary.profile, exportsMap);
        }
        for (const exported of summary.exported_clients)
          exportsMap.set(exported.export_name, {
            origin: exported.origin,
            base_url: exported.base_url ?? null,
            bindingId: exported.binding_id ?? exported.export_name,
          });
      }
      if ((summary.reexported_clients?.length ?? 0) > 0) {
        let byProfile = reexportedByUnit.get(unit.id);
        if (byProfile === undefined) {
          byProfile = new Map();
          reexportedByUnit.set(unit.id, byProfile);
        }
        let reexportMap = byProfile.get(summary.profile);
        if (reexportMap === undefined) {
          reexportMap = new Map();
          byProfile.set(summary.profile, reexportMap);
        }
        for (const reexported of summary.reexported_clients!)
          reexportMap.set(reexported.export_name, {
            source_specifier: reexported.source_specifier,
            source_name: reexported.source_name,
          });
      }
      if ((summary.local_exports?.length ?? 0) > 0) {
        let byProfile = localExportsByUnit.get(unit.id);
        if (byProfile === undefined) {
          byProfile = new Map();
          localExportsByUnit.set(unit.id, byProfile);
        }
        const candidates = new Set(summary.marker_export_candidates);
        byProfile.set(
          summary.profile,
          new Map(
            summary.local_exports!.map((name) => [name, candidates.has(name)]),
          ),
        );
      }
      if ((summary.wildcard_reexports?.length ?? 0) > 0) {
        let byProfile = wildcardsByUnit.get(unit.id);
        if (byProfile === undefined) {
          byProfile = new Map();
          wildcardsByUnit.set(unit.id, byProfile);
        }
        byProfile.set(summary.profile, summary.wildcard_reexports!);
      }
    }
  }

  const uniqueOriginFor = (profile: string): string | null => {
    const origins = originsByProfile.get(profile);
    return origins !== undefined && origins.size === 1
      ? [...origins][0]!
      : null;
  };

  const resolveImportedExport = (
    fromId: string,
    profile: string,
    specifier: string | undefined,
    importedName: string | undefined,
  ):
    | {
        readonly sourceId: string;
        readonly origin: string | null;
        readonly base_url: string | null;
        readonly matchedClient: boolean;
        readonly ambiguous?: false;
      }
    | { readonly ambiguous: true }
    | { readonly nonClient: true }
    | undefined => {
    if (specifier === undefined || importedName === undefined) return undefined;
    const initialTarget = resolveRelativeUnitId(
      fromId,
      urlById.get(fromId),
      specifier,
      knownIds,
      idsByUrl,
    );
    if (initialTarget === undefined) return undefined;
    const queue: { readonly unitId: string; readonly name: string }[] = [
      { unitId: initialTarget, name: importedName },
    ];
    const visited = new Set<string>();
    let markerUnitId: string | undefined;
    const bindings = new Map<
      string,
      {
        readonly sourceId: string;
        readonly origin: string | null;
        readonly base_url: string | null;
        readonly matchedClient: boolean;
        readonly markerCandidate?: true;
      }
    >();
    let unresolved = false;
    while (queue.length > 0) {
      const current = queue.shift()!;
      const visitKey = compositeKey([current.unitId, current.name]);
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);
      // A namespace object is not one of the client values it exports.
      if (current.name === "*") return { nonClient: true };
      const exportsMap = exportedByUnit.get(current.unitId)?.get(profile);
      if (exportsMap !== undefined) {
        if (exportsMap.has(current.name)) {
          const exported = exportsMap.get(current.name)!;
          bindings.set(compositeKey([current.unitId, exported.bindingId]), {
            sourceId: current.unitId,
            origin: exported.origin,
            base_url: exported.base_url ?? null,
            matchedClient: true,
          });
          continue;
        }
      }
      if (
        markerUnitId === undefined &&
        markersByUnitProfile.get(current.unitId)?.has(profile) === true
      )
        markerUnitId = current.unitId;
      // ECMAScript ResolveExport priority: explicit local declarations shadow wildcards.
      const localExports = localExportsByUnit.get(current.unitId)?.get(profile);
      const localShadows = localExports?.has(current.name) === true;
      if (localShadows) {
        bindings.set(visitKey, {
          sourceId: current.unitId,
          origin: null,
          base_url: null,
          matchedClient: false,
          ...(localExports?.get(current.name) === true &&
          markersByUnitProfile.get(current.unitId)?.has(profile) === true
            ? { markerCandidate: true as const }
            : {}),
        });
        continue;
      }
      const reexportsMap = reexportedByUnit.get(current.unitId)?.get(profile);
      const forwarded = reexportsMap?.get(current.name);
      if (forwarded !== undefined) {
        const nextUnit = resolveRelativeUnitId(
          current.unitId,
          urlById.get(current.unitId),
          forwarded.source_specifier,
          knownIds,
          idsByUrl,
        );
        if (nextUnit !== undefined) {
          queue.push({ unitId: nextUnit, name: forwarded.source_name });
        } else unresolved = true;
        continue;
      }
      if (current.name === "default") continue;
      const wildcards = wildcardsByUnit.get(current.unitId)?.get(profile) ?? [];
      for (const wildSpec of wildcards) {
        const nextUnit = resolveRelativeUnitId(
          current.unitId,
          urlById.get(current.unitId),
          wildSpec,
          knownIds,
          idsByUrl,
        );
        if (nextUnit !== undefined) {
          queue.push({ unitId: nextUnit, name: current.name });
        } else unresolved = true;
      }
    }
    // Resolve identities before selecting a client: distinct exports stay ambiguous
    // even when they point at the same service; a diamond may reach one binding twice.
    if (unresolved || bindings.size > 1) return { ambiguous: true };
    if (bindings.size === 1) {
      const binding = bindings.values().next().value!;
      return binding.matchedClient || binding.markerCandidate === true
        ? binding
        : undefined;
    }
    return markerUnitId === undefined
      ? undefined
      : {
          sourceId: markerUnitId,
          origin: null,
          base_url: null,
          matchedClient: false,
        };
  };

  const stripHttpOrigin = (value: string): string => {
    const match = /^https?:\/\/[^/?#]+(.*)$/iu.exec(value);
    if (match === null) return value;
    return match[1]!.startsWith("/") ? match[1]! : `/${match[1]!}`;
  };

  const applyOrigin = (value: string, origin: string | null): string =>
    origin !== null && value.startsWith("/") && !value.startsWith("//")
      ? `${origin}${value}`
      : value;

  return units.map((unit) => {
    const endpoints = unit.endpoints.flatMap((endpoint) => {
      if (
        endpoint.sdk_profile === undefined ||
        endpoint.binding_evidence === undefined
      )
        return endpoint;
      const profile = endpoint.sdk_profile;
      const literalFactory =
        endpoint.binding_evidence.origin_source === "literal-factory";
      if (literalFactory) return endpoint;
      const resolvedImport = resolveImportedExport(
        unit.id,
        profile,
        endpoint.binding_evidence.import_specifier,
        endpoint.binding_evidence.imported_name,
      );
      if (resolvedImport !== undefined && "nonClient" in resolvedImport)
        return [];
      if (resolvedImport?.ambiguous === true) return endpoint;
      const bundleOrigin = uniqueOriginFor(profile);

      const resolvedClientImport =
        resolvedImport !== undefined && resolvedImport.matchedClient
          ? resolvedImport
          : undefined;
      const basePath = /^https?:\/\//iu.test(endpoint.value)
        ? stripHttpOrigin(endpoint.value)
        : endpoint.value;
      const origin =
        endpoint.binding_evidence.basis === "client-factory-binding"
          ? null
          : resolvedClientImport !== undefined
            ? resolvedClientImport.origin
            : bundleOrigin;
      const nextValue =
        endpoint.binding_evidence.basis === "client-factory-binding"
          ? endpoint.value
          : resolvedClientImport !== undefined
            ? supabaseSdkEndpointUrl(basePath, resolvedClientImport.base_url)
            : applyOrigin(basePath, origin);
      const nextOriginSource: JavaScriptSdkBindingEvidence["origin_source"] =
        endpoint.binding_evidence.basis === "client-factory-binding"
          ? endpoint.binding_evidence.origin_source
          : origin !== null
            ? resolvedClientImport?.origin !== null &&
              resolvedClientImport?.origin !== undefined
              ? "literal-factory"
              : "bundle-literal"
            : "unknown";
      const nextResolvedSource =
        resolvedImport?.sourceId ?? endpoint.binding_evidence.resolved_source;
      if (
        nextValue === endpoint.value &&
        nextOriginSource === endpoint.binding_evidence.origin_source &&
        nextResolvedSource === endpoint.binding_evidence.resolved_source
      )
        return endpoint;
      return {
        ...endpoint,
        value: nextValue,
        binding_evidence: {
          ...endpoint.binding_evidence,
          ...(nextResolvedSource === undefined
            ? {}
            : { resolved_source: nextResolvedSource }),
          origin_source: nextOriginSource,
        },
      };
    });

    const promotedCalls: BundleSdkUnitOutput<Endpoint>["promotedCalls"][number][] =
      [];
    for (const deferred of unit.deferredCalls) {
      const resolvedImport = resolveImportedExport(
        unit.id,
        deferred.profile,
        deferred.import_specifier,
        deferred.imported_name,
      );
      if (
        resolvedImport === undefined ||
        "nonClient" in resolvedImport ||
        resolvedImport.ambiguous === true
      )
        continue;
      // Table `.from(...)` chains require a proven exported client binding across chunks;
      // `.rpc(...)` also accepts an imported binding from a chunk carrying Supabase runtime markers.
      const isTableChain =
        deferred.mechanism.endsWith(":from") ||
        deferred.mechanism.includes(":from.");
      if (isTableChain && !resolvedImport.matchedClient) continue;
      // Marker-only imported units do not carry an established client URL, so keep origin unknown.
      const resolvedValue = supabaseSdkEndpointUrl(
        deferred.value,
        resolvedImport.base_url,
      );
      const basis: JavaScriptSdkBindingEvidence["basis"] =
        "imported-client-binding";
      const originSource: JavaScriptSdkBindingEvidence["origin_source"] =
        resolvedImport.matchedClient && resolvedImport.origin !== null
          ? "literal-factory"
          : "unknown";
      promotedCalls.push({
        ...deferred,
        resolvedValue,
        binding_evidence: {
          state: "inferred",
          basis,
          ...(deferred.receiver === undefined
            ? {}
            : { receiver: deferred.receiver }),
          ...(deferred.import_specifier === undefined
            ? {}
            : { import_specifier: deferred.import_specifier }),
          ...(deferred.imported_name === undefined
            ? {}
            : { imported_name: deferred.imported_name }),
          resolved_source: resolvedImport.sourceId,
          origin_source: originSource,
        },
      });
    }

    return { id: unit.id, endpoints, promotedCalls };
  });
};
