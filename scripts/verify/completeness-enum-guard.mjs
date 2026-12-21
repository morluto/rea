import { unmarkedMatchCount } from "./reason-marker.mjs";

const zodEnumLiterals = /\bz\s*\.\s*enum\s*\(\s*\[([^\]]*)\]/gu;

export const COMPLETENESS_ENUM_MARKERS = [
  "detail-level",
  "lifecycle-state",
  "domain-vocabulary",
];

const isCompletenessVocabulary = ([, literals]) =>
  literals.includes('"complete"') && !literals.includes('"summary"');

/**
 * @param {string} content source with comments blanked (`blankComments`)
 * @param {{ readonly source: string } | undefined} file the raw source, read
 *   for reason markers
 */
export const localCompletenessEnumCount = (content, file) => {
  const matches = [...content.matchAll(zodEnumLiterals)].filter(
    isCompletenessVocabulary,
  );
  return file === undefined
    ? matches.length
    : unmarkedMatchCount(file.source, matches, COMPLETENESS_ENUM_MARKERS);
};
