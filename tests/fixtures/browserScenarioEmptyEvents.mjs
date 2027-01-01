/** @returns {ReturnType<import("../../src/browser/BrowserScenarioSessionPort.js").BrowserScenarioSessionPort["events"]>} */
export const emptyBrowserScenarioEvents = () => ({
  retained: 0,
  dropped: 0,
  items: [],
  omissions: {
    by_kind: [],
    network_transactions: [],
    network_transaction_range: null,
  },
});
