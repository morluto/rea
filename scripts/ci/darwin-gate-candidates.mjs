const PLATFORM_LITERAL = /["'`](?:darwin|linux)["'`]/u;
const GATE_METHOD = /\.\s*(?:skipIf|runIf)\b/u;
const CASE_METHOD = /\b(?:for|each)\b/u;

const mayGateTest = (source, platformLiteral) =>
  platformLiteral.test(source) &&
  (GATE_METHOD.test(source) ||
    (source.includes("?") &&
      CASE_METHOD.test(source) &&
      /\b(?:process|os)\b/u.test(source) &&
      /\bplatform\b/u.test(source)));

export const mayGateTestToDarwin = (source) =>
  mayGateTest(source, PLATFORM_LITERAL);

export const mayGateTestToWindows = (source) =>
  mayGateTest(source, /["'`](?:win32|darwin|linux)["'`]/u);
