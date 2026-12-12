const localProcedure = () => ({
  external: false,
  thunk: false,
  thunk_target: null,
});

const importedLabel = () => ({
  primary: false,
  dynamic: false,
  external: false,
  type: "label",
  source: "imported",
});

const analyzedFunction = () => ({
  primary: true,
  dynamic: false,
  external: false,
  type: "function",
  source: "analysis",
});

// Golden projection of Ghidra 12.1.4 list_procedures/list_names on macOS arm64.
// Source: tests/conformance/swift/type-inventory.swift, compiled with swiftc -O -g.
// Includes selected procedure entries, all their symbols, and an off-entry metadata symbol.
export const GHIDRA_SWIFT_INVENTORY = {
  procedures: [
    {
      address: "0x100000858",
      value: "entry",
      procedure: localProcedure(),
    },
    {
      address: "0x100000954",
      value: "main::Pair::init",
      procedure: localProcedure(),
    },
    {
      address: "0x100000958",
      value: "main::$swiftIndirect",
      procedure: localProcedure(),
    },
    {
      address: "0x1000009bc",
      value: "main::Pair::set_a",
      procedure: localProcedure(),
    },
    {
      address: "0x100000a28",
      value: "main::Scorer::$score",
      procedure: localProcedure(),
    },
    {
      address: "0x100000ab4",
      value: "main::Pair::typeMetadataAccessor",
      procedure: localProcedure(),
    },
    {
      address: "0x100000ac4",
      value: "main::Scorer::typeMetadataAccessor",
      procedure: localProcedure(),
    },
  ],
  symbols: [
    {
      address: "0x100000858",
      value: "_main",
      symbol: importedLabel(),
    },
    {
      address: "0x100000858",
      value: "entry",
      symbol: {
        primary: true,
        dynamic: false,
        external: false,
        type: "function",
        source: "imported",
      },
    },
    {
      address: "0x100000954",
      value: "_$s4main4PairV1a1bACSi_SitcfC",
      symbol: importedLabel(),
    },
    {
      address: "0x100000954",
      value: "_$s4main4PairV1aSivM.resume.0",
      symbol: importedLabel(),
    },
    {
      address: "0x100000954",
      value: "_$s4main4PairV1aSivg",
      symbol: importedLabel(),
    },
    {
      address: "0x100000954",
      value: "_$s4main4PairV1bSivM.resume.0",
      symbol: importedLabel(),
    },
    {
      address: "0x100000954",
      value: "_$s4main6ScorerVACycfC",
      symbol: importedLabel(),
    },
    {
      address: "0x100000954",
      value: "main::Pair::init",
      symbol: analyzedFunction(),
    },
    {
      address: "0x100000958",
      value: "_$s4main13swiftIndirectySiAA7Scoring_p_SitF",
      symbol: importedLabel(),
    },
    {
      address: "0x100000958",
      value: "main::$swiftIndirect",
      symbol: analyzedFunction(),
    },
    {
      address: "0x1000009bc",
      value: "_$s4main4PairV1aSivs",
      symbol: importedLabel(),
    },
    {
      address: "0x1000009bc",
      value: "main::Pair::set_a",
      symbol: analyzedFunction(),
    },
    {
      address: "0x100000a28",
      value: "_$s4main6ScorerV5scoreyS2iFTf4nd_n",
      symbol: importedLabel(),
    },
    {
      address: "0x100000a28",
      value: "main::Scorer::$score",
      symbol: analyzedFunction(),
    },
    {
      address: "0x100000ab4",
      value: "_$s4main4PairVMa",
      symbol: importedLabel(),
    },
    {
      address: "0x100000ab4",
      value: "main::Pair::typeMetadataAccessor",
      symbol: analyzedFunction(),
    },
    {
      address: "0x100000ac4",
      value: "_$s4main6ScorerVMa",
      symbol: importedLabel(),
    },
    {
      address: "0x100000ac4",
      value: "main::Scorer::typeMetadataAccessor",
      symbol: analyzedFunction(),
    },
    {
      address: "0x100000c0c",
      value: "_$s4main4PairVMn",
      symbol: importedLabel(),
    },
  ],
};
