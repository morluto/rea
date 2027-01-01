import type * as t from "@babel/types";

export interface JavaScriptSdkSourceRange {
  readonly start: { readonly line: number; readonly column: number };
  readonly end: { readonly line: number; readonly column: number };
}

export type JavaScriptSdkHttpMethod =
  | "GET"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE"
  | "HEAD"
  | "OPTIONS";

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

export interface JavaScriptSdkClientSummary {
  readonly profile: string;
  readonly origins: readonly string[];
  readonly exported_clients: readonly {
    readonly export_name: string;
    readonly binding_id?: string;
    readonly origin: string | null;
    readonly base_url?: string | null;
  }[];
  readonly reexported_clients?: readonly {
    readonly export_name: string;
    readonly source_specifier: string;
    readonly source_name: string;
  }[];
  readonly local_exports?: readonly string[];
  readonly marker_export_candidates?: readonly string[];
  readonly wildcard_reexports?: readonly string[];
  readonly has_sdk_marker: boolean;
}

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
  readonly offset?: number;
  readonly location: JavaScriptSdkSourceRange;
}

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

export interface JavaScriptClientSdkScan {
  inspect(node: t.Node): void;
  finish(): {
    readonly endpoints: readonly JavaScriptClientSdkEndpoint[];
    readonly clientSummaries: readonly JavaScriptSdkClientSummary[];
    readonly deferredCalls: readonly JavaScriptSdkDeferredCall[];
  };
}
