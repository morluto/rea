import type { ProviderIdentity } from "../ports/AnalysisProvider.js";

export const PLAYWRIGHT_BROWSER_SCENARIO_PROVIDER_IDENTITY: ProviderIdentity =
  Object.freeze({
    id: "rea-playwright-browser-scenario",
    name: "REA Playwright browser scenario capture provider",
    version: "1",
  });

export const CDP_ELECTRON_PROVIDER_IDENTITY: ProviderIdentity = Object.freeze({
  id: "rea-cdp-electron",
  name: "REA Electron file-page CDP observation provider",
  version: "1",
});

export const PLAYWRIGHT_ELECTRON_ACTIVE_PROVIDER_IDENTITY: ProviderIdentity =
  Object.freeze({
    id: "rea-playwright-electron-active",
    name: "REA Playwright active Electron observation provider",
    version: "1",
  });
