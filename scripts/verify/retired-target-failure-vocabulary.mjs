// The TargetFailure model (#14239) is the only vocabulary for why a target
// could not be read. These retired carriers and spellings must not return:
// each one restated a kind the model owns. Worker protocols use the model's
// kinds (`malformed`, `truncated`) on the wire, too.
const RETIRED_FORMAT_PATTERNS = [
  /\breason\s*(?::|===?|!==?)\s*["']format["']/u,
  /["']format["']\s*(?:===?|!==?)\s*(?:[\w$]+(?:\[[^\]\r\n]*\]|\([^()\r\n]*\))*\??\.)*reason\b/u,
  /"reason"\s*:\s*"format"/u,
  /Failure\(\s*["']format["']\s*,/u,
  /["']format["']\s*\|\s*["'](?:unsupported|malformed|truncated|unrecognized)["']/u,
  /["'](?:unsupported|malformed|truncated|unrecognized)["']\s*\|\s*["']format["']/u,
];

export const usesRetiredTargetFailureVocabulary = (content) => {
  if (
    content.includes("TargetError") &&
    /\bAnalysis(?:Unsupported|Malformed)TargetError\b/u.test(content)
  )
    return true;
  if (
    content.includes("Issue") &&
    /\b(?:MachoReadIssue|FatSliceRangeIssue)\b/u.test(content)
  )
    return true;
  if (!content.includes("format")) return false;
  return (
    (content.includes("format_failure") &&
      /\bformat_failure\b/u.test(content)) ||
    (/["']format["']/u.test(content) &&
      RETIRED_FORMAT_PATTERNS.some((pattern) => pattern.test(content)))
  );
};
