import { appendAll } from "../appendAll.js";
import type { JavaScriptBindingIndex } from "./javascriptSemanticState.js";
import type {
  JavaScriptClientSdkEndpoint,
  JavaScriptClientSdkScan,
  JavaScriptSdkClientSummary,
  JavaScriptSdkDeferredCall,
} from "./javascriptClientSdkTypes.js";
import { createSupabaseSdkScan } from "./javascriptSupabaseSdkProfile.js";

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
        appendAll(endpoints, result.endpoints);
        appendAll(clientSummaries, result.clientSummaries);
        appendAll(deferredCalls, result.deferredCalls);
      }
      return { endpoints, clientSummaries, deferredCalls };
    },
  };
};
