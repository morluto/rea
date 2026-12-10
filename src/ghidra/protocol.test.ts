import { expect, it } from "vitest";

import { ghidraReplyEnvelope } from "./protocol.js";

const failure = (error: Record<string, unknown>) => {
  const parsed = ghidraReplyEnvelope.parse(
    JSON.stringify({ id: 3, ok: false, error }),
  );
  if (!parsed.ok) throw parsed.error;
  return ghidraReplyEnvelope.remoteFailure(parsed.value);
};

it("keeps every candidate the bridge sends for an ambiguous selector", () => {
  expect(
    failure({
      code: "procedure_ambiguous",
      message: "Ghidra procedure name is ambiguous: work",
      candidates: ["0x1000", "0x1300"],
    }),
  ).toMatchObject({
    code: "procedure_ambiguous",
    candidates: ["0x1000", "0x1300"],
  });
  expect(
    failure({ code: "procedure_not_found", message: "Unknown" })?.candidates,
  ).toBeUndefined();
});

it("refuses a candidate list that cannot describe an ambiguity", () => {
  expect(
    ghidraReplyEnvelope.parse(
      JSON.stringify({
        id: 3,
        ok: false,
        error: {
          code: "procedure_ambiguous",
          message: "Ghidra procedure name is ambiguous: work",
          candidates: ["0x1000"],
        },
      }),
    ).ok,
  ).toBe(false);
});

it("keeps the measured value a bounded refusal requires", () => {
  expect(
    failure({
      code: "parenthesis_depth_limit",
      message: "signature nests parentheses 10 levels deep",
      required_value: 10,
    }),
  ).toMatchObject({ code: "parenthesis_depth_limit", requiredValue: 10 });
  expect(
    failure({ code: "procedure_not_found", message: "Unknown" })?.requiredValue,
  ).toBeUndefined();
  expect(
    ghidraReplyEnvelope.parse(
      JSON.stringify({
        id: 3,
        ok: false,
        error: {
          code: "signature_length_limit",
          message: "x",
          required_value: 0,
        },
      }),
    ).ok,
  ).toBe(false);
});

it("keeps the failing parameter field when the bridge reports one", () => {
  expect(
    failure({
      code: "invalid_regex_pattern",
      message: "Invalid regex pattern [: Unclosed character class at index 0",
      field: "mnemonic",
    }),
  ).toMatchObject({
    code: "invalid_regex_pattern",
    field: "mnemonic",
  });
  expect(
    failure({ code: "invalid_regex_pattern", message: "bad" })?.field,
  ).toBeUndefined();
  expect(
    ghidraReplyEnvelope.parse(
      JSON.stringify({
        id: 3,
        ok: false,
        error: {
          code: "invalid_regex_pattern",
          message: "bad",
          field: "",
        },
      }),
    ).ok,
  ).toBe(false);
});
