import type {
  JavaScriptSourceRange,
  JavaScriptStaticPathContext,
} from "./javascriptStaticAnalysisTypes.js";

interface ElectronFindingLocation {
  readonly module_key: string | null;
  readonly module_runtime?: string;
  readonly location: JavaScriptSourceRange;
}

export type ElectronStaticValue =
  | {
      readonly status: "literal";
      readonly value: string | number | boolean | null;
      readonly expression: null;
    }
  | {
      readonly status: "dynamic";
      readonly value: null;
      readonly expression: string;
    };

export interface ElectronWebPreference {
  readonly name: string;
  readonly value: ElectronStaticValue;
}

export type ElectronBrowserWindowPreload =
  | {
      readonly preload_path: string;
      readonly preload_resolution_context: JavaScriptStaticPathContext;
    }
  | {
      readonly preload_path: null;
      readonly preload_resolution_context: null;
    };

export type ElectronWindowConstructor =
  | "BrowserWindow"
  | "BaseWindow"
  | "BrowserView"
  | "WebContentsView";

export type ElectronBrowserWindowFinding = ElectronBrowserWindowPreload &
  ElectronFindingLocation & {
    /**
     * Constructor that produced this surface. Absent means `BrowserWindow`; the
     * others are named so the construction site is never read as a window API.
     */
    readonly window_constructor?: Exclude<
      ElectronWindowConstructor,
      "BrowserWindow"
    >;
    readonly options_status: "object-literal" | "dynamic" | "missing";
    readonly web_preferences_status: "object-literal" | "dynamic" | "missing";
    readonly web_preferences: readonly ElectronWebPreference[];
    readonly resolution_sources?: readonly JavaScriptSourceRange[];
    readonly loader_authority?: "candidate";
  };

export type ElectronContextBridgeApiKey =
  | { readonly api_key: string; readonly api_key_expression: null }
  | { readonly api_key: null; readonly api_key_expression: string }
  | { readonly api_key: null; readonly api_key_expression: null };

export type ElectronContextBridgeFinding = ElectronContextBridgeApiKey &
  ElectronFindingLocation & {
    readonly resolution_basis?: "wrapper-substitution";
    readonly world: "main" | "isolated";
    readonly world_id: ElectronStaticValue | null;
    readonly api_status: "object-literal" | "dynamic" | "missing";
    readonly members: readonly string[];
    readonly unknown_members: number;
    readonly loader_authority?: "candidate";
  };

export type ElectronIpcDescriptor =
  | {
      readonly side: "renderer";
      readonly operation:
        | "send"
        | "send-sync"
        | "post-message"
        | "send-to-host";
      readonly mode: "send";
    }
  | {
      readonly side: "renderer";
      readonly operation: "invoke";
      readonly mode: "invoke";
    }
  | {
      readonly side: "renderer" | "main";
      readonly operation: "on" | "once";
      readonly mode: "listen";
    }
  | {
      readonly side: "main";
      readonly operation: "handle" | "handle-once";
      readonly mode: "handle";
    };

type ElectronIpcHandler =
  | {
      readonly mode: "send" | "invoke";
      readonly handler_kind: null;
      readonly handler_location: null;
    }
  | {
      readonly mode: "listen" | "handle";
      readonly handler_kind: "missing";
      readonly handler_location: null;
    }
  | {
      readonly mode: "listen" | "handle";
      readonly handler_kind:
        | "inline-function"
        | "identifier"
        | "member-expression"
        | "dynamic-expression";
      readonly handler_location: JavaScriptSourceRange;
    };

export interface ElectronIpcReceiver {
  readonly kind: "web-contents" | "main-frame";
  readonly owner_location: JavaScriptSourceRange;
}

interface ElectronIpcFindingContext extends ElectronFindingLocation {
  readonly receiver?: ElectronIpcReceiver;
  readonly resolution_basis?: "wrapper-substitution";
  readonly loader_authority?: "candidate";
  readonly handler_source_sha256?: string;
  readonly invocation_location?: JavaScriptSourceRange;
}

export type ElectronIpcFinding = ElectronIpcDescriptor &
  ElectronIpcHandler &
  ElectronIpcFindingContext &
  (
    | {
        readonly channel: string;
        readonly channel_expression: null;
        readonly channel_basis?: "static-value";
      }
    | {
        readonly channel: null;
        readonly channel_expression: string;
        readonly invocation_channels?: "literal";
        readonly guarded_invocation_channels?: readonly string[];
      }
  );

export interface ElectronSenderValidationFinding extends ElectronFindingLocation {
  readonly subject:
    | "sender-url"
    | "sender-origin"
    | "sender-frame"
    | "sender-id"
    | "frame-id"
    | "process-id";
  readonly mechanism: string;
  readonly expected: ElectronStaticValue;
  readonly enforcement: "unknown";
  readonly loader_authority?: "candidate";
}

interface ElectronUtilityProcessFindingState extends ElectronFindingLocation {
  readonly service_name: string | null;
  readonly loader_authority?: "candidate";
}

export type ElectronUtilityProcessFinding = ElectronUtilityProcessFindingState &
  (
    | {
        readonly module_path: string;
        readonly module_resolution_context: JavaScriptStaticPathContext;
        readonly module_expression: null;
      }
    | {
        readonly module_path: null;
        readonly module_resolution_context: null;
        readonly module_expression: string;
      }
  );

export interface ElectronNativeAddonBindingFinding extends ElectronFindingLocation {
  readonly specifier: string;
  readonly binding_kind: "import" | "require" | "re-export";
  readonly module_kind: "import" | "require";
  readonly members: readonly string[];
  readonly namespace_access?: boolean;
  readonly dynamic_member_access?: boolean;
  readonly loader_authority?: "candidate";
}

export interface ElectronProtocolFinding extends ElectronFindingLocation {
  readonly api: string;
  readonly role:
    | "os-default-client"
    | "privileged-scheme"
    | "handler"
    | "interceptor";
  readonly scheme: ElectronStaticValue;
  readonly session: "default-protocol" | "default-session";
  readonly enabled_privileges: readonly string[] | null;
  readonly loader_authority?: "candidate";
}

export type ElectronDynamicCodeSource =
  | {
      readonly source_path: string;
      readonly source_path_base?:
        | "source-directory"
        | "literal-path"
        | undefined;
      readonly source_resolution_context: JavaScriptStaticPathContext;
      readonly source_expression: null;
    }
  | {
      readonly source_path: null;
      readonly source_resolution_context: null;
      readonly source_expression: string;
    };

export interface ElectronDynamicCodeFinding extends ElectronFindingLocation {
  readonly api: "vm.Script" | "vm.compileFunction";
  readonly cached_data_status: "declared" | "absent" | "unknown";
  readonly cached_data: ElectronDynamicCodeSource;
  readonly source_text: ElectronStaticValue;
}

export interface ElectronStaticFindings {
  readonly app_path_changes?: readonly ElectronAppPathChangeFinding[];
  readonly browser_windows: readonly ElectronBrowserWindowFinding[];
  readonly context_bridge_apis: readonly ElectronContextBridgeFinding[];
  readonly ipc: readonly ElectronIpcFinding[];
  readonly sender_validations: readonly ElectronSenderValidationFinding[];
  readonly utility_processes: readonly ElectronUtilityProcessFinding[];
  readonly native_addon_bindings: readonly ElectronNativeAddonBindingFinding[];
  readonly protocols: readonly ElectronProtocolFinding[];
  readonly dynamic_code?: readonly ElectronDynamicCodeFinding[];
  readonly call_paths?: readonly ElectronCallPath[];
}

export interface ElectronAppPathChangeFinding extends ElectronFindingLocation {
  readonly loader_authority?: "candidate";
}

export interface ElectronCallPathStep {
  readonly kind:
    | "exposure"
    | "factory"
    | "function"
    | "call"
    | "ipc"
    | "terminal";
  readonly label: string;
  readonly location: JavaScriptSourceRange;
  readonly module_key: string | null;
  readonly module_runtime: string | null;
}

export interface ElectronCallPath {
  readonly loader_authority?: "candidate";
  readonly entry_kind: "bridge-member" | "ipc-handler";
  readonly entry: string;
  readonly entry_path?: readonly string[];
  readonly channel: string | null;
  readonly terminal: string;
  readonly resolution: "candidate";
  readonly steps: readonly ElectronCallPathStep[];
  readonly conditions: readonly {
    readonly expression: string;
    readonly location: JavaScriptSourceRange;
  }[];
}
