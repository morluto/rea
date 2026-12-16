// The CI planning job runs before dependencies are installed, so it cannot
// load the parser that darwin-gated-tests.mjs uses to decide a gate exactly.
// Keep the candidate check broader than the parser. A case list can use a
// module constant, so the platform comparison and the conditional need not
// appear together.

const PLATFORM_LITERAL = /["'`](?:darwin|linux)["'`]/u;
const GATE_METHOD = /\.\s*(?:skipIf|runIf)\b/u;
const CASE_METHOD = /\b(?:for|each)\b/u;

/** Whether a test module's text could gate a test to macOS. */
export const mayGateTestToDarwin = (source) =>
  PLATFORM_LITERAL.test(source) &&
  (GATE_METHOD.test(source) ||
    (source.includes("?") &&
      CASE_METHOD.test(source) &&
      /\bprocess\b/u.test(source) &&
      /\bplatform\b/u.test(source)));
