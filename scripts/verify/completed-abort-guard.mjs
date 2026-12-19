const parenthesized = String.raw`\((?:[^()]|\([^()]*\))*\)`;
const segment = String.raw`(?:(?:\??\.#?[A-Za-z_$][\w$]*|(?:\?\.)?\[[^[\]]*\]|(?:\?\.)?${parenthesized})!?)`;
const okAccess = String.raw`(?:[A-Za-z_$][\w$]*|${parenthesized})!?${segment}*\??\.ok!?`;
const parenthesizedOperands = (operand) =>
  String.raw`(?:${operand}|\((?:${operand})\)|\(\((?:${operand})\)\))`;
const completedAbortReclassification = new RegExp(
  String.raw`(?<![\w$#.?\])]|!\s*)${parenthesizedOperands(okAccess)}\s*&&\s*${parenthesizedOperands(String.raw`(?:isAborted${parenthesized}|[\w.?]*signal\??\.aborted!?)`)}`,
  "gu",
);

/** @param {string} content */
export const completedAbortReclassificationCount = (content) =>
  content.match(completedAbortReclassification)?.length ?? 0;
