// The TargetFailure model (#14239) is the only vocabulary for why a target
// could not be read. These retired carriers and spellings must not return:
// each one restated a kind the model owns. Worker protocols use the model's
// kinds (`malformed`, `truncated`) on the wire, too.
// Reason comparisons count in either operand order and with strict or loose
// equality, including an optional chain before the property.
const RETIRED_TARGET_FAILURE_VOCABULARY = [
  /\bAnalysisUnsupportedTargetError\b/u,
  /\bAnalysisMalformedTargetError\b/u,
  /\bMachoReadIssue\b/u,
  /\bFatSliceRangeIssue\b/u,
  /\bformat_failure\b/u,
  /\breason\s*(?::|===?|!==?)\s*["']format["']/u,
  /["']format["']\s*(?:===?|!==?)\s*(?:[\w$]+\??\.)*reason\b/u,
  /"reason"\s*:\s*"format"/u,
  /Failure\(\s*["']format["']\s*,/u,
  /["']format["']\s*\|\s*["'](?:unsupported|malformed|truncated|unrecognized)["']/u,
  /["'](?:unsupported|malformed|truncated|unrecognized)["']\s*\|\s*["']format["']/u,
];

export const usesRetiredTargetFailureVocabulary = (content) =>
  RETIRED_TARGET_FAILURE_VOCABULARY.some((pattern) => pattern.test(content));
