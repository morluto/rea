const HELPER_SUCCESS_WRAPPER = Buffer.from(
  JSON.stringify({ ok: true, result: {} }),
);

export const NATIVE_UI_OUTPUT_BUDGET_BYTES = 64 * 1024 * 1024;
export const NATIVE_UI_OUTPUT_WEIGHT = 2;

export const NATIVE_UI_HELPER_ENVELOPE_BYTES =
  HELPER_SUCCESS_WRAPPER.byteLength - Buffer.byteLength("{}");

export const NATIVE_UI_HELPER_MAX_BUFFER =
  NATIVE_UI_OUTPUT_BUDGET_BYTES + NATIVE_UI_HELPER_ENVELOPE_BYTES;
