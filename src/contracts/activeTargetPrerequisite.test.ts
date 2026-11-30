import { describe, expect, it } from "vitest";

import {
  ACTIVE_TARGET_PREREQUISITE,
  contractRequiresActiveTarget,
  operationRequiresActiveTarget,
  withActiveTargetPrerequisite,
} from "./activeTargetPrerequisite.js";
import { toolContract } from "./toolContracts.js";

const PATH_TOOLS = [
  "inspect_model_artifact",
  "inspect_nuget_nupkg",
  "inspect_oci_image_layout",
  "inspect_python_pyc",
  "inspect_rust_binary",
  "inspect_vsix_package",
  "inspect_apk_signature",
  "inspect_deb_package",
  "inspect_desktop_application",
  "inspect_erlang_beam",
  "inspect_go_binary",
  "inspect_gpu_code_objects",
  "inspect_il2cpp_metadata",
  "inspect_electron_fuses",
  "inspect_labview_artifact",
  "inspect_sqlite_database",
  "inspect_wasm_artifact",
  "inspect_evm_interface",
  "inspect_signal_decoders",
  "decode_signal_recording",
  "inspect_packet_fields",
  "inspect_packet_capture",
  "demangle_swift",
  "inspect_artifact",
] as const;

const SESSION_TOOLS = [
  "search_strings",
  "binary_overview",
  "analyze_function",
  "extract_artifact",
  "decode_interface_builder",
  "inspect_keyed_archive",
  "inspect_asset_catalog",
  "trace_dylib_resolution",
  "inspect_macho",
  "list_architectures",
  "get_navigation_context",
] as const;

describe("active target prerequisite", () => {
  it("marks session tools and leaves path tools alone", () => {
    for (const name of SESSION_TOOLS)
      expect(contractRequiresActiveTarget(toolContract(name)), name).toBe(true);
    for (const name of PATH_TOOLS)
      expect(contractRequiresActiveTarget(toolContract(name)), name).toBe(
        false,
      );
    expect(operationRequiresActiveTarget("search_strings")).toBe(true);
    expect(operationRequiresActiveTarget("inspect_go_binary")).toBe(false);
    expect(operationRequiresActiveTarget("not_a_tool")).toBe(false);
  });

  it("appends the advertised sentence only when a target is required", () => {
    expect(withActiveTargetPrerequisite("Read strings.", true)).toBe(
      `Read strings.\n\n${ACTIVE_TARGET_PREREQUISITE}`,
    );
    expect(withActiveTargetPrerequisite("Read a path.", false)).toBe(
      "Read a path.",
    );
  });
});
