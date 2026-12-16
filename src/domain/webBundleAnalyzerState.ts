import type { WebPageInspection } from "./browserObservationSchemas.js";
import type {
  JavaScriptSdkClientSummary,
  JavaScriptSdkHttpMethod,
} from "./javascript/javascriptClientSdkTypes.js";
import type {
  WebBundleAnalysis,
  WebBundleCallSite,
} from "./webBundleAnalysis.js";

/** One deferred SDK call captured during per-script web bundle analysis. */
export interface WebBundleDeferredSdkCall {
  readonly profile: string;
  readonly value: string;
  readonly mechanism: string;
  readonly method?: JavaScriptSdkHttpMethod;
  readonly target_name: string;
  readonly argument_keys?: readonly string[];
  readonly receiver?: string;
  readonly import_specifier?: string;
  readonly imported_name?: string;
  readonly location: {
    readonly script_key: string;
    readonly line: number | null;
    readonly column: number | null;
  };
}

type BundleObservations = WebBundleAnalysis["observations"];
type BrowserScript = WebPageInspection["scripts"]["items"][number];
type IncludedSource = Extract<BrowserScript["source"], { included: true }>;

/** Captured script whose source bytes are available for inert analysis. */
export type IncludedScript = Omit<BrowserScript, "source"> & {
  readonly source: IncludedSource;
};

/** Mutable facts shared by per-script inspection and bundle result assembly. */
export interface AnalysisAccumulator {
  readonly edges: BundleObservations["chunks"]["edges"];
  readonly routes: BundleObservations["routes"];
  readonly endpoints: BundleObservations["endpoints"];
  /** Browser requests whose URL argument could not be resolved statically. */
  readonly unresolvedEndpoints: WebBundleCallSite[];
  readonly sdkClients: JavaScriptSdkClientSummary[];
  readonly deferredSdkCalls: WebBundleDeferredSdkCall[];
  readonly webMcp: BundleObservations["webmcp_declarations"];
  readonly inferences: WebBundleAnalysis["inferences"];
  readonly seen: Set<string>;
  visitedNodes: number;
  parsedScripts: number;
  readonly failedScripts: string[];
  readonly recoveredScripts: string[];
  readonly widenedScripts: string[];
}

export const createWebBundleAnalysisAccumulator = (): AnalysisAccumulator => ({
  edges: [],
  routes: [],
  endpoints: [],
  unresolvedEndpoints: [],
  sdkClients: [],
  deferredSdkCalls: [],
  webMcp: [],
  inferences: [],
  seen: new Set(),
  visitedNodes: 0,
  parsedScripts: 0,
  failedScripts: [],
  recoveredScripts: [],
  widenedScripts: [],
});

export const isIncludedScript = (
  script: BrowserScript,
): script is IncludedScript => script.source.included;
