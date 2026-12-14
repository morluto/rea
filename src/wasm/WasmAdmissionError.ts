import { AdmissionError } from "../kernel/AdmissionError.js";

const WASM_ADMISSION_CODES = [
  "incomplete_string",
  "unsupported_escape",
  "incomplete_comment",
  "malformed_form",
  "name_missing",
  "incomplete_import",
  "incomplete_export",
  "unrecognized_section_row",
  "unsupported_section_name",
  "section_header_mismatch",
  "custom_header_mismatch",
  "section_count_mismatch",
  "section_ranges",
  "section_coverage",
  "unsupported_module_prefix",
  "unexpected_string",
  "unexpected_second_module",
  "unbalanced_output",
  "unexpected_text",
  "incomplete_output",
  "path_not_absolute",
  "executable_not_found",
  "incomplete_tool_profile",
] as const;

export type WasmAdmissionCode = (typeof WASM_ADMISSION_CODES)[number];

export class WasmAdmissionError extends AdmissionError<WasmAdmissionCode> {
  readonly _tag = "WasmAdmissionError";
  override name = this._tag;
}
