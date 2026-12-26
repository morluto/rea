// The TargetFailure model (#14239) is the only vocabulary for why a target
// could not be read. These retired carriers and spellings must not return:
// each one restated a kind the model owns. Worker protocols use the model's
// kinds (`malformed`, `truncated`) on the wire, too.
const RETIRED_NAME =
  /\b(?:Analysis(?:Unsupported|Malformed)TargetError|MachoReadIssue|FatSliceRangeIssue|format_failure)\b/u;

const RETIRED_FORMAT_PATTERNS = [
  /\breason\s*(?::|===?|!==?)\s*["']format["']/u,
  /["']format["']\s*(?:===?|!==?)\s*(?:[\w$]+(?:\[[^\]\r\n]*\]|\([^()\r\n]*\))*\??\.)*reason\b/u,
  /"reason"\s*:\s*"format"/u,
  /Failure\(\s*["']format["']\s*,/u,
  /["']format["']\s*\|\s*["'](?:unsupported|malformed|truncated|unrecognized)["']/u,
  /["'](?:unsupported|malformed|truncated|unrecognized)["']\s*\|\s*["']format["']/u,
];

export const usesRetiredTargetFailureVocabulary = (content) =>
  RETIRED_NAME.test(content) ||
  ((content.includes('"format') || content.includes("'format")) &&
    RETIRED_FORMAT_PATTERNS.some((pattern) => pattern.test(content)));
