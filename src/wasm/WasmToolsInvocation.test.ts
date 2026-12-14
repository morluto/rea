import { describe, expect, it } from "vitest";

import * as wasmArtifactDomain from "../domain/wasm/wasmArtifact.js";
import {
  WASM_TOOLS_COMMAND_ARGUMENTS,
  WASM_TOOLS_FEATURES,
} from "./WasmToolsInvocation.js";

describe("wasm-tools invocation ownership", () => {
  it("keeps argument construction out of the domain", () => {
    expect(wasmArtifactDomain).not.toHaveProperty(
      "WASM_TOOLS_COMMAND_ARGUMENTS",
    );
    expect(wasmArtifactDomain).not.toHaveProperty("WASM_TOOLS_FEATURES");
  });

  it("runs the five subcommands in the order the report records them", () => {
    expect(WASM_TOOLS_FEATURES).toBe("all,-component-model");
    expect(WASM_TOOLS_COMMAND_ARGUMENTS).toHaveLength(
      wasmArtifactDomain.WASM_TOOLS_COMMAND_COUNT,
    );
    expect(
      WASM_TOOLS_COMMAND_ARGUMENTS.map(([subcommand]) => subcommand),
    ).toEqual(["validate", "validate", "objdump", "print", "print"]);
    expect(WASM_TOOLS_COMMAND_ARGUMENTS.at(-1)).toContain("--skeleton");
    for (const args of WASM_TOOLS_COMMAND_ARGUMENTS)
      expect(args.at(-1)).toBe("module.wasm");
  });
});
