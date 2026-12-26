import { CDP_BROWSER_PROVIDER_IDENTITY } from "../domain/comparisonEvidenceIdentity.js";
import type { AnalysisSettingsReader } from "../domain/analysisSettings.js";
import { HOST_PLATFORM } from "../platform/HostPlatform.js";
import { snapshotEnvironment } from "../process/snapshotEnvironment.js";
import type {
  OptionalObservationProviders,
  OptionalProviderLoadFailure,
  OptionalProviderLoadResult,
} from "../ports/OptionalObservationProviders.js";
import {
  PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY,
  CDP_ELECTRON_PROVIDER_IDENTITY,
  PLAYWRIGHT_ELECTRON_ACTIVE_PROVIDER_IDENTITY,
} from "../browser/providerIdentities.js";
import { V8_INSPECTOR_PROVIDER_IDENTITY } from "../inspector/providerIdentity.js";
import type { V8InspectorAdmission } from "../inspector/V8InspectorProvider.js";
import type { WebBundleAnalysisAdmission } from "../browser/IsolatedWebBundleAnalyzer.js";
import { err, ok, type Result } from "../domain/result.js";
import { errorMessage } from "../kernel/errorMessage.js";

export type OptionalObservationFactories = {
  readonly [Port in keyof OptionalObservationProviders]-?: () => Promise<
    NonNullable<OptionalObservationProviders[Port]>
  >;
};

export const createOptionalObservationFactories = (
  selectedEnvironment: Readonly<Record<string, string | undefined>>,
  settings?: AnalysisSettingsReader,
): OptionalObservationFactories => {
  const environment = snapshotEnvironment(
    selectedEnvironment,
    HOST_PLATFORM.platform,
  );
  let runtimeAdmission: V8InspectorAdmission | undefined;
  let webBundleAdmission: WebBundleAnalysisAdmission | undefined;
  return {
    browserObservation: async () => {
      const browser = await import("./browserObservation.js");
      const { WebBundleAnalysisAdmission: Admission } =
        await import("../browser/IsolatedWebBundleAnalyzer.js");
      webBundleAdmission ??= new Admission();
      return browser.createBrowserObservationProvider(
        webBundleAdmission,
        environment,
        settings,
      );
    },
    browserScenarioCapture: async () =>
      (await import("./browserScenario.js")).createBrowserScenarioProvider(
        environment,
      ),
    electronObservation: async () =>
      (
        await import("./electronObservation.js")
      ).createElectronObservationProvider(environment, settings),
    electronActiveObservation: async () =>
      (await import("./electronScenario.js")).createElectronScenarioProvider(
        environment,
      ),
    javascriptRuntimeObservation: async () => {
      const runtime = await import("./javascriptRuntimeObservation.js");
      runtimeAdmission ??= new runtime.V8InspectorAdmission();
      return runtime.createJavaScriptRuntimeObservationProvider(
        environment,
        settings,
        runtimeAdmission,
      );
    },
  };
};

const loadPort = async <Port>(
  factory: () => Promise<Port>,
  providerId: string,
): Promise<Result<Port, OptionalProviderLoadFailure>> => {
  try {
    return ok(await factory());
  } catch (cause: unknown) {
    return err({
      providerId,
      reason: errorMessage(cause),
    });
  }
};

export const loadOptionalObservationProviders = async (
  factories: OptionalObservationFactories,
): Promise<OptionalProviderLoadResult> => {
  const [browser, scenario, electron, electronActive, runtime] =
    await Promise.all([
      loadPort(factories.browserObservation, CDP_BROWSER_PROVIDER_IDENTITY.id),
      loadPort(
        factories.browserScenarioCapture,
        PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY.id,
      ),
      loadPort(
        factories.electronObservation,
        CDP_ELECTRON_PROVIDER_IDENTITY.id,
      ),
      loadPort(
        factories.electronActiveObservation,
        PLAYWRIGHT_ELECTRON_ACTIVE_PROVIDER_IDENTITY.id,
      ),
      loadPort(
        factories.javascriptRuntimeObservation,
        V8_INSPECTOR_PROVIDER_IDENTITY.id,
      ),
    ]);
  return {
    ...(browser.ok ? { browserObservation: browser.value } : {}),
    ...(scenario.ok ? { browserScenarioCapture: scenario.value } : {}),
    ...(electron.ok ? { electronObservation: electron.value } : {}),
    ...(electronActive.ok
      ? { electronActiveObservation: electronActive.value }
      : {}),
    ...(runtime.ok ? { javascriptRuntimeObservation: runtime.value } : {}),
    optionalProviderLoadFailures: {
      ...(browser.ok ? {} : { browserObservation: browser.error }),
      ...(scenario.ok ? {} : { browserScenarioCapture: scenario.error }),
      ...(electron.ok ? {} : { electronObservation: electron.error }),
      ...(electronActive.ok
        ? {}
        : { electronActiveObservation: electronActive.error }),
      ...(runtime.ok ? {} : { javascriptRuntimeObservation: runtime.error }),
    },
  };
};

export const optionalObservationOwners = ({
  optionalProviderLoadFailures: _failures,
  ...providers
}: OptionalProviderLoadResult) => {
  const owners = new Map<
    object,
    { name: string; close: () => Promise<void> }
  >();
  for (const [name, provider] of Object.entries(providers)) {
    if (provider?.close !== undefined && !owners.has(provider))
      owners.set(provider, { name, close: provider.close.bind(provider) });
  }
  return owners.values();
};
