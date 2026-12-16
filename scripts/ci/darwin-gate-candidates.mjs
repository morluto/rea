const PLATFORM_LITERAL = /["'`](?:darwin|linux)["'`]/u;
const GATE_METHOD = /\.\s*(?:skipIf|runIf)\b/u;
const CASE_METHOD = /\b(?:for|each)\b/u;

export const mayGateTestToDarwin = (source) =>
  PLATFORM_LITERAL.test(source) &&
  (GATE_METHOD.test(source) ||
    (source.includes("?") &&
      CASE_METHOD.test(source) &&
      /\bprocess\b/u.test(source) &&
      /\bplatform\b/u.test(source)));
