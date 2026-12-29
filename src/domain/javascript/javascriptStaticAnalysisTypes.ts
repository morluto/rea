import type { ElectronStaticFindings } from "./electronStaticAnalysisTypes.js";
import type {
  JavaScriptSdkBindingEvidence,
  JavaScriptSdkClientSummary,
  JavaScriptSdkDeferredCall,
  JavaScriptSdkHttpMethod,
} from "./javascriptClientSdkTypes.js";
import type { JavaScriptRouteSourceFacts } from "./javascriptRouteFacts.js";
import type { JavaScriptStaticCoverage } from "./javascriptStaticCoverage.js";

export const JAVASCRIPT_AST_FINGERPRINT_ALGORITHM = "babel-ast-v3";

export const VITE_OUTPUT_DEPENDENCY_PREFIX = "vite-output:";

export type JavaScriptStaticPathContext =
  | "module-specifier"
  | "filesystem-expression";

export interface JavaScriptSourcePoint {
  readonly line: number;
  readonly column: number;
}

export interface JavaScriptSourceRange {
  readonly start: JavaScriptSourcePoint;
  readonly end: JavaScriptSourcePoint;
}

interface JavaScriptStaticReferenceState {
  readonly operation: "load" | "resolve";
  readonly kind:
    | "static-import"
    | "dynamic-import"
    | "require"
    | "worker"
    | "service-worker"
    | "worklet";
  readonly module_key: string | null;
  readonly module_runtime?: string;
  readonly resolution_base_path?: string;
  readonly loader?: "commonjs-loader" | "factory-loader" | "create-require";
  readonly loader_authority?: "candidate";
  readonly path_base?: "source-directory";
  readonly location: JavaScriptSourceRange;
}

export type JavaScriptStaticReference = JavaScriptStaticReferenceState &
  (
    | { readonly specifier: string; readonly expression: null }
    | { readonly specifier: null; readonly expression: string }
  );

export interface JavaScriptStaticEndpoint {
  readonly kind: "route" | "network";
  readonly value: string;
  readonly mechanism: string;
  readonly interpretation?: "candidate";
  readonly resolution?: "partial";
  readonly method?: JavaScriptSdkHttpMethod;
  readonly sdk_profile?: string;
  readonly target_name?: string;
  readonly argument_keys?: readonly string[];
  readonly binding_evidence?: JavaScriptSdkBindingEvidence;
  readonly module_key: string | null;
  readonly module_runtime?: string;
  readonly location: JavaScriptSourceRange;
}

export interface JavaScriptStaticStorage {
  readonly kind:
    | "local-storage"
    | "session-storage"
    | "indexed-db"
    | "cache-storage"
    | "sqlite";
  readonly interpretation?: "candidate";
  readonly name: string | null;
  readonly mechanism: string;
  readonly module_key: string | null;
  readonly module_runtime?: string;
  readonly location: JavaScriptSourceRange;
}

export interface JavaScriptNativeBridgeCall {
  readonly bridge: "cordova";
  readonly service: string | null;
  readonly service_expression: string | null;
  readonly action: string | null;
  readonly action_expression: string | null;
  readonly value_basis?: "static-value";
  readonly interpretation?: "candidate";
  readonly module_key: string | null;
  readonly module_runtime?: string;
  readonly location: JavaScriptSourceRange;
}

interface JavaScriptBundlerModuleState {
  readonly module_key: string;
  readonly factory_require_name: string | null;
  readonly source_sha256: string;
  readonly exports: readonly string[];
  readonly location: JavaScriptSourceRange;
}

export interface JavaScriptBundlerModule extends JavaScriptBundlerModuleState {
  readonly structural_fingerprint_sha256: string;
  readonly structural_fingerprint_algorithm: typeof JAVASCRIPT_AST_FINGERPRINT_ALGORITHM;
}

export interface JavaScriptBundlerRegistration {
  readonly bundler: "webpack" | "rspack" | "esbuild";
  readonly runtime: string;
  readonly chunk_keys: readonly string[];
  readonly unknown_chunk_keys: number;
  readonly runtime_require_name: string | null;
  readonly runtime_module_cache_status: "observed" | "not-observed";
  readonly entry_module_keys: readonly string[];
  readonly unknown_entry_module_keys: number;
  readonly async_chunk_keys: readonly string[];
  readonly unknown_async_chunk_keys: number;
  readonly modules: readonly JavaScriptBundlerModule[];
  readonly location: JavaScriptSourceRange;
}

export interface JavaScriptRolePath {
  readonly role: "preload" | "renderer";
  readonly loader_authority?: "candidate";
  readonly path: string;
  readonly resolution_context: JavaScriptStaticPathContext;
  readonly path_base?: "source-directory";
  readonly mechanism: string;
  readonly module_key: string | null;
  readonly module_runtime?: string;
  readonly location: JavaScriptSourceRange;
}

export interface JavaScriptStaticAnalysis {
  readonly parse_status: "complete" | "partial" | "failed";
  readonly analysis_coverage: JavaScriptStaticCoverage;
  readonly parse_error_count: number;
  readonly visited_ast_nodes: number;
  readonly references: readonly JavaScriptStaticReference[];
  readonly endpoints: readonly JavaScriptStaticEndpoint[];
  readonly routes?: JavaScriptRouteSourceFacts;
  readonly storage: readonly JavaScriptStaticStorage[];
  readonly native_bridge_calls?: readonly JavaScriptNativeBridgeCall[];
  readonly bundler_registrations: readonly JavaScriptBundlerRegistration[];
  readonly role_paths: readonly JavaScriptRolePath[];
  readonly source_map_urls: readonly {
    readonly declared_url: string;
    readonly location: JavaScriptSourceRange;
  }[];
  readonly vendors: readonly string[];
  readonly sdk_clients?: readonly JavaScriptSdkClientSummary[];
  readonly deferred_sdk_calls?: readonly JavaScriptSdkDeferredCall[];
  readonly electron: ElectronStaticFindings;
  readonly loaderCondition?: string;
  readonly limitations: readonly string[];
}
