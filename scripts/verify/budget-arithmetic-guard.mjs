import { markedLineNumbers } from "./reason-marker.mjs";

const NOT_AN_ALLOWANCE = "not-an-allowance";

const memberDeclaration =
  /^ {2}(?:(?:private|protected|public|readonly|static|declare)\s+)*(#?\w+)\s*[?!]?\s*[:=]/u;
const namedAllowance =
  /this\.#?\w*(?:[Rr]emaining|[Rr]etained|[Uu]sed)\w*\s*[-+]=/gu;

const adjusted =
  /(?:\+\+|--)this\.(#?\w+)|this\.(#?\w+)\s*(?:[-+]=|\+\+|--)|this\.(#?\w+)\s*=\s*this\.\3\s*[-+]/gu;

const escape = (name) => name.replaceAll("$", "\\$");

const comparedIn = (body, name) => {
  const field = `this\\.${escape(name)}\\b`;
  const comparison = "(?<![=<>])[<>](?![<>])";
  return new RegExp(
    `${field}[^;\\n]*${comparison}|${comparison}[^;\\n]*${field}`,
    "u",
  ).test(body);
};

const limitName =
  "\\b\\w*(?:[Mm][Aa][Xx]|[Ll][Ii][Mm][Ii][Tt]|[Aa][Ll][Ll][Oo][Ww][Aa][Nn][Cc][Ee]|[Bb][Uu][Dd][Gg][Ee][Tt]|[Cc][Aa][Pp][Aa][Cc][Ii][Tt][Yy])\\w*";

const comparedWithLimit = (scope, name) => {
  const field = `this\\.${escape(name)}\\b`;
  const comparison = "(?<![=<>])[<>]=?(?![<>])";
  return new RegExp(
    `${field}[^;\\n]*${comparison}[^;\\n]*${limitName}|${limitName}[^;\\n]*${comparison}[^;\\n]*${field}`,
    "u",
  ).test(scope);
};

const isNamedAllowance = (text) =>
  new RegExp(`^${namedAllowance.source}$`, "u").test(text);

const topLevelClass =
  /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+(\w+)[^\n]*\{\n([\s\S]*?)^\}/gmu;

const limitedFields = (scope, exempt) => {
  const limited = new Set();
  for (const match of scope.matchAll(adjusted)) {
    const name = match[1] ?? match[2] ?? match[3];
    if (isNamedAllowance(match[0]) || limited.has(name) || exempt.has(name))
      continue;
    if (comparedWithLimit(scope, name)) limited.add(name);
  }
  return limited.size;
};

const newlines = (text) => text.split("\n").length - 1;

const exemptClassFields = (raw) => {
  const exempt = new Map();
  if (!raw.includes(NOT_AN_ALLOWANCE)) return exempt;
  const marked = markedLineNumbers(raw, [NOT_AN_ALLOWANCE]);
  const lines = raw.split("\n");
  for (const match of raw.matchAll(topLevelClass)) {
    const first = newlines(raw.slice(0, match.index));
    const last = first + newlines(match[0]);
    const fields = new Set();
    for (let line = first + 1; line < last; line += 1) {
      const name = marked.has(line)
        ? memberDeclaration.exec(lines[line])?.[1]
        : undefined;
      if (name !== undefined) fields.add(name);
    }
    if (fields.size > 0) exempt.set(match[1], fields);
  }
  return exempt;
};

const fieldOf = (text) => /this\.(#?\w+)/u.exec(text)?.[1];

const namedAllowances = (scope, exempt) =>
  [...scope.matchAll(namedAllowance)].filter(
    (match) => !exempt.has(fieldOf(match[0])),
  ).length;

const NONE = new Set();

/**
 * @param {string} content source with comments blanked (`blankComments`)
 * @param {{ readonly source: string } | undefined} file the raw source, read
 *   for not-an-allowance markers
 */
export const budgetArithmeticCount = (content, file) => {
  const exempt =
    file === undefined ? new Map() : exemptClassFields(file.source);
  let count = 0;
  let outside = content;
  for (const [whole, name, body] of content.matchAll(topLevelClass)) {
    outside = outside.replace(whole, "");
    const fields = exempt.get(name) ?? NONE;
    count += namedAllowances(body, fields);
    if (name.endsWith("Budget")) {
      for (const match of body.matchAll(adjusted)) {
        const field = match[1] ?? match[2] ?? match[3];
        if (isNamedAllowance(match[0]) || fields.has(field)) continue;
        if (comparedIn(body, field)) count += 1;
      }
    } else count += limitedFields(body, fields);
  }
  return count + namedAllowances(outside, NONE) + limitedFields(outside, NONE);
};
