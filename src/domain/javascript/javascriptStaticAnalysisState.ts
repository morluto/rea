import type * as t from "@babel/types";
import type { JavaScriptElectronIdentity } from "./javascriptSemanticAnalysis.js";
import type { JavaScriptBundlerFactoryRoles } from "./javascriptBundlerFactoryRoles.js";
import type { JavaScriptOpenReceiverFact } from "./javascriptSemanticReceiverFacts.js";
import type {
  JavaScriptClientSdkScan,
  JavaScriptSdkBindingEvidence,
  JavaScriptSdkClientSummary,
  JavaScriptSdkDeferredCall,
  JavaScriptSdkHttpMethod,
} from "./javascriptClientSdkTypes.js";
import type { JavaScriptRpcScan } from "./javascriptRpcEndpoint.js";
import type { JavaScriptStaticPathIntrinsicQuery } from "./javascriptStaticAnalysisHelpers.js";
import type { JavaScriptExpressionShapeResolver } from "./javascriptSemanticExpressionShapes.js";

import type {
  JavaScriptBundlerRegistration,
  JavaScriptNativeBridgeCall,
  JavaScriptRolePath,
  JavaScriptStaticAnalysis,
  JavaScriptStaticEndpoint,
  JavaScriptStaticReference,
  JavaScriptStaticStorage,
} from "./javascriptStaticAnalysisTypes.js";
import type {
  ElectronAppPathChangeFinding,
  ElectronCallPath,
  ElectronBrowserWindowFinding,
  ElectronContextBridgeFinding,
  ElectronIpcFinding,
  ElectronNativeAddonBindingFinding,
  ElectronSenderValidationFinding,
  ElectronProtocolFinding,
  ElectronDynamicCodeFinding,
  ElectronUtilityProcessFinding,
  ElectronWindowConstructor,
} from "./electronStaticAnalysisTypes.js";
import { JavaScriptModuleRangeIndex } from "./javascriptStaticAnalysisFindings.js";

export interface JavaScriptModuleRange {
  readonly start: number;
  readonly end: number;
  readonly key: string;
  readonly runtime: string;
  readonly requireName: string | null;
}

export interface LocatedJavaScriptFinding<Value> {
  readonly offset: number;
  readonly value: Value;
}

export type JavaScriptCallLike =
  | t.CallExpression
  | t.OptionalCallExpression
  | t.NewExpression;

interface PendingNamedCall {
  readonly node: JavaScriptCallLike;
  readonly name: string;
}

export interface JavaScriptAnalysisAccumulator {
  readonly pendingBundlerExports: {
    readonly factory: t.Node;
    readonly roles: JavaScriptBundlerFactoryRoles;
    readonly exports: string[];
  }[];
  readonly unusedFactoryDefaults: Set<t.Node>;
  readonly pendingModuleRequireCalls: JavaScriptCallLike[];
  readonly appPathChanges: LocatedJavaScriptFinding<ElectronAppPathChangeFinding>[];
  electronCallPaths?: readonly ElectronCallPath[];
  electronCallPathLimits?: Set<"wrapper_visits" | "wrapper_depth">;
  readonly references: LocatedJavaScriptFinding<JavaScriptStaticReference>[];
  readonly endpoints: LocatedJavaScriptFinding<JavaScriptStaticEndpoint>[];
  readonly sdkClients: JavaScriptSdkClientSummary[];
  readonly deferredSdkCalls: LocatedJavaScriptFinding<JavaScriptSdkDeferredCall>[];
  readonly pendingNetworkCalls: PendingNamedCall[];
  readonly pendingSqliteCalls: PendingNamedCall[];
  readonly storage: LocatedJavaScriptFinding<JavaScriptStaticStorage>[];
  readonly nativeBridgeCalls: LocatedJavaScriptFinding<JavaScriptNativeBridgeCall>[];
  readonly pendingNativeBridge: (t.CallExpression | t.OptionalCallExpression)[];
  readonly roles: LocatedJavaScriptFinding<JavaScriptRolePath>[];
  readonly sourceMaps: JavaScriptStaticAnalysis["source_map_urls"][number][];
  readonly registrations: JavaScriptBundlerRegistration[];
  readonly browserWindows: LocatedJavaScriptFinding<ElectronBrowserWindowFinding>[];
  readonly pendingBrowserWindows: {
    readonly node: t.NewExpression;
    readonly constructor: ElectronWindowConstructor;
  }[];
  readonly contextBridgeApis: LocatedJavaScriptFinding<ElectronContextBridgeFinding>[];
  readonly ipc: LocatedJavaScriptFinding<ElectronIpcFinding>[];
  readonly pendingIpcChannels: Map<number, t.Node>;
  readonly senderValidations: LocatedJavaScriptFinding<ElectronSenderValidationFinding>[];
  readonly utilityProcesses: LocatedJavaScriptFinding<ElectronUtilityProcessFinding>[];
  readonly nativeAddonBindings: LocatedJavaScriptFinding<ElectronNativeAddonBindingFinding>[];
  readonly pendingNativeAddonBindings: (
    | t.VariableDeclarator
    | t.AssignmentExpression
  )[];
  readonly protocols: LocatedJavaScriptFinding<ElectronProtocolFinding>[];
  readonly dynamicCode: LocatedJavaScriptFinding<ElectronDynamicCodeFinding>[];
  readonly pendingDynamicCode: (t.NewExpression | t.CallExpression)[];
  readonly moduleRangeIndex: JavaScriptModuleRangeIndex;
  readonly factoryRequireBindingIds: Set<string>;
  readonly seen: Set<string>;
  bundlerExportHelpersObserved: boolean;
  visitedNodes: number;
  unknownFindings: number;
}

export interface JavaScriptFindingContext {
  readonly pathIntrinsics?: JavaScriptStaticPathIntrinsicQuery;
  readonly nodeBuiltinExport?: (
    callee: t.Node,
    name: string,
    modules: readonly string[],
  ) => boolean;
  readonly electronExportIntact?: (path: readonly string[]) => boolean;
  readonly browserWindowReceiver?: (
    node: t.Node,
    site: t.Node,
    suffix: readonly string[],
  ) =>
    | {
        readonly owner: t.NewExpression;
        readonly path: readonly string[];
        readonly authority: { readonly loader_authority?: "candidate" };
      }
    | undefined;
  readonly xhrOpenRequest?: (node: t.Node) => boolean;
  readonly workletModuleLoad?: (node: t.Node) => boolean;
  readonly rendererLoad?: (
    callee: t.Node,
    site: t.Node,
  ) => { readonly loader_authority?: "candidate" } | undefined;
  readonly rpcScan: JavaScriptRpcScan;
  readonly clientSdkScan?: JavaScriptClientSdkScan;
  readonly expressionShapes: JavaScriptExpressionShapeResolver;
  readonly nativeBridgeMayBeCalled?: boolean;
  readonly source: string;
  readonly accumulator: JavaScriptAnalysisAccumulator;
  readonly vitePreloadDependencyTable: {
    readonly helper: t.Node;
    readonly dependencies: readonly (string | undefined)[];
  } | null;
  readonly openReceiverFacts?: ReadonlyMap<number, JavaScriptOpenReceiverFact>;
  readonly electronBindings?: ReadonlyMap<number, readonly string[]>;
  readonly electronCandidateBindings?: ReadonlyMap<number, readonly string[]>;
  readonly electronInvocationPath?: (
    node: t.CallExpression | t.OptionalCallExpression,
  ) => readonly string[] | undefined;
  readonly electronBoundCallable?: JavaScriptElectronIdentity["boundCallable"];
  readonly electronAppPathChangePossible?: (node: t.Node) => boolean;
  readonly electronCandidateAppPathChangePossible?: (node: t.Node) => boolean;
}

export interface JavaScriptReferenceInput {
  readonly operation?: JavaScriptStaticReference["operation"];
  readonly node: t.Node;
  readonly kind: JavaScriptStaticReference["kind"];
  readonly specifier: string | undefined;
  readonly resolutionBasePath?: string;
  readonly loader?: JavaScriptStaticReference["loader"];
  readonly loaderAuthority?: "candidate";
  readonly pathBase?: JavaScriptStaticReference["path_base"];
}

export interface JavaScriptEndpointInput {
  readonly node: t.Node;
  readonly kind: JavaScriptStaticEndpoint["kind"];
  readonly value: string;
  readonly mechanism: string;
  readonly interpretation?: "candidate";
  readonly resolution?: "partial";
  readonly method?: JavaScriptSdkHttpMethod;
  readonly sdkProfile?: string;
  readonly targetName?: string;
  readonly argumentKeys?: readonly string[];
  readonly bindingEvidence?: JavaScriptSdkBindingEvidence;
}

export interface LocatedJavaScriptFindingInput<
  Value extends { readonly module_key: string | null },
> {
  readonly collection: LocatedJavaScriptFinding<Value>[];
  readonly key: string;
  readonly node: t.Node;
  readonly value: Value;
}

export const createJavaScriptAnalysisAccumulator = (
  sourceLength: number,
): JavaScriptAnalysisAccumulator => ({
  pendingBundlerExports: [],
  unusedFactoryDefaults: new Set(),
  pendingModuleRequireCalls: [],
  appPathChanges: [],
  references: [],
  endpoints: [],
  sdkClients: [],
  deferredSdkCalls: [],
  pendingNetworkCalls: [],
  storage: [],
  pendingSqliteCalls: [],
  nativeBridgeCalls: [],
  pendingNativeBridge: [],
  roles: [],
  sourceMaps: [],
  registrations: [],
  browserWindows: [],
  pendingBrowserWindows: [],
  contextBridgeApis: [],
  ipc: [],
  pendingIpcChannels: new Map(),
  senderValidations: [],
  utilityProcesses: [],
  nativeAddonBindings: [],
  pendingNativeAddonBindings: [],
  protocols: [],
  dynamicCode: [],
  pendingDynamicCode: [],
  moduleRangeIndex: new JavaScriptModuleRangeIndex(sourceLength),
  factoryRequireBindingIds: new Set(),
  seen: new Set(),
  bundlerExportHelpersObserved: false,
  visitedNodes: 0,
  unknownFindings: 0,
});
