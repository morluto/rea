import { posix } from "node:path";

import type { JavaScriptBindingIndex } from "./javascriptSemanticState.js";
import type {
  JavaScriptClientSdkEndpoint,
  JavaScriptClientSdkScan,
  JavaScriptSdkBindingEvidence,
  JavaScriptSdkClientSummary,
  JavaScriptSdkDeferredCall,
  JavaScriptSdkHttpMethod,
} from "./javascriptClientSdkTypes.js";
import { createSupabaseSdkScan } from "./javascriptSupabaseSdkProfile.js";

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
  const presenceByProfile = new Set<string>();
  const exportedByUnit = new Map<
    string,
    Map<string, Map<string, string | null>>
  >();

  for (const unit of units) {
    for (const summary of unit.sdkClients) {
      if (summary.has_sdk_marker) presenceByProfile.add(summary.profile);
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
          exportsMap.set(exported.export_name, exported.origin);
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
    | { readonly sourceId: string; readonly origin: string | null }
    | undefined => {
    if (specifier === undefined || importedName === undefined) return undefined;
    const targetId = resolveRelativeUnitId(
      fromId,
      urlById.get(fromId),
      specifier,
      knownIds,
      idsByUrl,
    );
    if (targetId === undefined) return undefined;
    const exportsMap = exportedByUnit.get(targetId)?.get(profile);
    if (exportsMap === undefined) return undefined;
    if (exportsMap.has(importedName)) {
      return {
        sourceId: targetId,
        origin: exportsMap.get(importedName) ?? null,
      };
    }
    if (importedName === "*" && exportsMap.size === 1) {
      const only = [...exportsMap.values()][0] ?? null;
      return { sourceId: targetId, origin: only };
    }
    return undefined;
  };

  const applyOrigin = (value: string, origin: string | null): string =>
    origin !== null && value.startsWith("/") && !value.startsWith("//")
      ? `${origin}${value}`
      : value;

  return units.map((unit) => {
    const endpoints = unit.endpoints.map((endpoint) => {
      if (
        endpoint.sdk_profile === undefined ||
        endpoint.binding_evidence === undefined
      )
        return endpoint;
      const profile = endpoint.sdk_profile;
      const resolvedImport = resolveImportedExport(
        unit.id,
        profile,
        endpoint.binding_evidence.import_specifier,
        endpoint.binding_evidence.imported_name,
      );
      const bundleOrigin = uniqueOriginFor(profile);
      // Do not overwrite an explicit or dynamic client factory binding (or a
      // resolved cross-chunk factory with a dynamic URL) using another client's literal origin.
      const origin =
        endpoint.binding_evidence.basis === "client-factory-binding"
          ? null
          : resolvedImport !== undefined
            ? resolvedImport.origin
            : bundleOrigin;
      const alreadyHasOrigin = /^https?:\/\//iu.test(endpoint.value);
      const nextValue = alreadyHasOrigin
        ? endpoint.value
        : applyOrigin(endpoint.value, origin);
      const nextOriginSource: JavaScriptSdkBindingEvidence["origin_source"] =
        alreadyHasOrigin
          ? endpoint.binding_evidence.origin_source
          : origin !== null
            ? resolvedImport?.origin !== null &&
              resolvedImport?.origin !== undefined
              ? "literal-factory"
              : "bundle-literal"
            : endpoint.binding_evidence.origin_source;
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
      const bundlePresent = presenceByProfile.has(deferred.profile);
      // Table `.from(...)` chains require positive receiver evidence across chunks;
      // never promote arbitrary `.from("x").select(...)` calls on bundle presence alone.
      const isTableChain =
        deferred.mechanism.endsWith(":from") ||
        deferred.mechanism.includes(":from.");
      if (isTableChain) {
        if (resolvedImport === undefined) continue;
      } else if (resolvedImport === undefined && !bundlePresent) {
        continue;
      }
      const origin =
        resolvedImport !== undefined
          ? resolvedImport.origin
          : uniqueOriginFor(deferred.profile);
      const resolvedValue = applyOrigin(deferred.value, origin);
      const basis: JavaScriptSdkBindingEvidence["basis"] =
        resolvedImport !== undefined
          ? "imported-client-binding"
          : "bundle-corroborated-receiver";
      const originSource: JavaScriptSdkBindingEvidence["origin_source"] =
        resolvedImport?.origin !== null && resolvedImport?.origin !== undefined
          ? "literal-factory"
          : origin !== null
            ? "bundle-literal"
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
          ...(resolvedImport === undefined
            ? {}
            : { resolved_source: resolvedImport.sourceId }),
          origin_source: originSource,
        },
      });
    }

    return { id: unit.id, endpoints, promotedCalls };
  });
};
