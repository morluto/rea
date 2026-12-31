export const GHIDRA_COMMON_BRIDGE_SOURCES = Object.freeze({
  bridge: "ReaGhidraBridge.java",
  delphiStrings: "ReaGhidraDelphiStrings.java",
  bundleActivator: "ReaGhidraBundleActivator.java",
  extensions: "ReaGhidraExtensions.java",
  loaderEntry: "ReaGhidraLoaderEntry.java",
  ownerWatch: "ReaGhidraOwnerWatch.java",
  prepareCom: "ReaGhidraPrepareCom.java",
  prepareRaw: "ReaGhidraPrepareRaw.java",
  prepareDol: "ReaGhidraPrepareDol.java",
  prepareElfLoad: "ReaGhidraPrepareElfLoad.java",
  applySeeds: "ReaGhidraApplySeeds.java",
  analysisOptions: "ReaGhidraAnalysisOptions.java",
  analyzerOptions: "ReaGhidraAnalyzerOptions.java",
  noReturnFix: "ReaGhidraNoReturnFix.java",
  mipsSoftFloat: "ReaGhidraMipsSoftFloat.java",
  xtensaCall0: "ReaGhidraXtensaCall0.java",
  xtensaLoops: "ReaGhidraXtensaLoops.java",
  riscvCallingConvention: "ReaGhidraRiscvCallingConvention.java",
} as const);

export const GHIDRA_BRIDGE_SOURCES = Object.freeze({
  ...GHIDRA_COMMON_BRIDGE_SOURCES,
  prepareIntelHex: "ReaGhidraPrepareIntelHex.java",
} as const);
