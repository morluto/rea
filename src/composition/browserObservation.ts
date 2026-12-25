import type { BrowserObservationPort } from "../ports/BrowserObservationPort.js";
import { CdpBrowserProvider } from "../browser/CdpBrowserProvider.js";
import type { WebBundleAnalysisAdmission } from "../browser/IsolatedWebBundleAnalyzer.js";
import { resolveJavaScriptMemberMutationAllowance } from "../config/javascriptMemberMutationAllowance.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";

export const createBrowserObservationProvider = (
  admission?: WebBundleAnalysisAdmission,
  environment?: Readonly<Record<string, string | undefined>>,
  settings?: AnalysisSettingsReader,
): BrowserObservationPort =>
  new CdpBrowserProvider(admission, () =>
    resolveJavaScriptMemberMutationAllowance(
      environment,
      settings?.().overrides,
    ),
  );
