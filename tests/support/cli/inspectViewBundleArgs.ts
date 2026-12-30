export const inspectViewBundleArgs = (request: object, bundle: string) => [
  "inspect-analysis-view",
  JSON.stringify(request),
  "--evidence-bundle",
  bundle,
  "--json",
];
