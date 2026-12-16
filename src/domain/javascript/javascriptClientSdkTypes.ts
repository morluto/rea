import type * as t from "@babel/types";

/** Structural parser coordinate range, matching JavaScriptSourceRange without a type cycle. */
export interface JavaScriptSdkSourceRange {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
}

/** HTTP methods established by a client SDK call shape. */
export type JavaScriptSdkHttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

/** Provenance for how a client SDK receiver and base origin were recognized. */
export interface JavaScriptSdkBindingEvidence {
  readonly state: "observed" | "inferred";
  readonly basis:
    | "client-factory-binding"
    | "imported-client-binding"
    | "sdk-call-shape"
    | "bundle-corroborated-receiver";
  readonly receiver?: string;
  readonly import_specifier?: string;
  readonly imported_name?: string;
  readonly resolved_source?: string;
  readonly origin_source: "literal-factory" | "bundle-literal" | "unknown";
}

/** Per-file summary of a recognized client SDK for cross-chunk resolution. */
export interface JavaScriptSdkClientSummary {
  readonly profile: string;
  readonly origins: readonly string[];
  readonly exported_clients: readonly {
    readonly export_name: string;
    readonly binding_id?: string;
    readonly origin: string | null;
    /** Older summaries retain only an origin, which cannot establish the configured path prefix. */
    readonly base_url?: string | null;
  }[];
  readonly reexported_clients?: readonly {
    readonly export_name: string;
    readonly source_specifier: string;
    readonly source_name: string;
  }[];
  readonly local_exports?: readonly string[];
  /** Same-source marker candidates whose factory value remains unresolved. */
  readonly marker_export_candidates?: readonly string[];
  readonly wildcard_reexports?: readonly string[];
  readonly has_sdk_marker: boolean;
}

/**
 * Call whose syntax matches an SDK operation on a receiver not locally proven
 * to belong to that SDK. Retained only until bundle-level resolution confirms
 * SDK presence or a cross-chunk client export.
 */
export interface JavaScriptSdkDeferredCall {
  readonly profile: string;
  readonly value: string;
  readonly mechanism: string;
  readonly method?: JavaScriptSdkHttpMethod;
  readonly target_name: string;
  readonly argument_keys?: readonly string[];
  readonly receiver?: string;
  readonly import_specifier?: string;
  readonly imported_name?: string;
  readonly module_key: string | null;
  readonly module_runtime?: string;
  /** Internal source byte offset for module attribution; stripped before serialization. */
  readonly offset?: number;
  readonly location: JavaScriptSdkSourceRange;
}

/** One network endpoint recovered from a client SDK call shape. */
export interface JavaScriptClientSdkEndpoint {
  readonly node: t.Node;
  readonly value: string;
  readonly mechanism: string;
  readonly sdk_profile: string;
  readonly resolution?: "partial";
  readonly method?: JavaScriptSdkHttpMethod;
  readonly target_name: string;
  readonly argument_keys?: readonly string[];
  readonly binding_evidence: JavaScriptSdkBindingEvidence;
}

/** Stateful per-source scanner for one or more client SDK profiles. */
export interface JavaScriptClientSdkScan {
  inspect(node: t.Node): void;
  finish(): {
    readonly endpoints: readonly JavaScriptClientSdkEndpoint[];
    readonly clientSummaries: readonly JavaScriptSdkClientSummary[];
    readonly deferredCalls: readonly JavaScriptSdkDeferredCall[];
  };
}
