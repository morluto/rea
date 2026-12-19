import { unmarkedMatchCount } from "./reason-marker.mjs";

const zodEnumArguments =
  /\bz\s*\.\s*enum\s*\(\s*(?:\[([^\]]*)\]|([A-Za-z_$][\w$]*)\s*(?=[,)]))/gu;
const topLevelConstArrays =
  /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=\s*\[([^\]]*)\]/gmu;

export const COMPLETENESS_ENUM_MARKERS = [
  "detail-level",
  "lifecycle-state",
  "domain-vocabulary",
];

const isCompletenessVocabulary = (literals) =>
  /["']complete["']/u.test(literals) && !/["']summary["']/u.test(literals);

/**
 * @param {string} content source with comments blanked (`blankComments`)
 * @param {{ readonly source: string } | undefined} file the raw source, read
 *   for reason markers
 */
export const localCompletenessEnumCount = (content, file) => {
  const declarations = new Map(
    [...content.matchAll(topLevelConstArrays)].map(([, name, literals]) => [
      name,
      literals,
    ]),
  );
  const matches = [...content.matchAll(zodEnumArguments)].filter((match) => {
    const literals = match[1] ?? declarations.get(match[2]);
    return literals !== undefined && isCompletenessVocabulary(literals);
  });
  return file === undefined
    ? matches.length
    : unmarkedMatchCount(file.source, matches, COMPLETENESS_ENUM_MARKERS);
};
