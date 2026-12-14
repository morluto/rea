export const WASM_TOOLS_FEATURES = "all,-component-model";

export const WASM_TOOLS_COMMAND_ARGUMENTS = [
  [
    "validate",
    "--features",
    WASM_TOOLS_FEATURES,
    "--color",
    "never",
    "module.wasm",
  ],
  [
    "validate",
    "--features",
    WASM_TOOLS_FEATURES,
    "--validate-custom",
    "--color",
    "never",
    "module.wasm",
  ],
  ["objdump", "--color", "never", "module.wasm"],
  [
    "print",
    "--features",
    WASM_TOOLS_FEATURES,
    "--color",
    "never",
    "module.wasm",
  ],
  [
    "print",
    "--features",
    WASM_TOOLS_FEATURES,
    "--skeleton",
    "--color",
    "never",
    "module.wasm",
  ],
] as const;
