import type { ScalarTag, Tags } from "yaml";

const yamlEscapes = /[\u007f-\u009f\u2028\u2029\ufffe\uffff]/gu;

const escapeYamlCharacter = (character: string): string => {
  if (character === "\u0085") return "\\N";
  if (character === "\u2028") return "\\L";
  if (character === "\u2029") return "\\P";
  const code = character.charCodeAt(0);
  return (code < 256 ? "\\x" : "\\u") + code.toString(16);
};

export const quoteYamlString = (value: string): string =>
  JSON.stringify(value).replace(yamlEscapes, escapeYamlCharacter);

type Stringifier = NonNullable<ScalarTag["stringify"]>;

export const preserveYamlString =
  (stringify: Stringifier): Stringifier =>
  (item, context, ...rest) => {
    const { value, type } = item;
    if (typeof value === "string") {
      if (value.search(yamlEscapes) !== -1) return quoteYamlString(value);
      const block = type === "BLOCK_LITERAL" || type === "BLOCK_FOLDED";
      if (
        value.includes("\t") ||
        value === "=" ||
        ((block || value.endsWith("\n")) && /^[ \n]*$/u.test(value))
      )
        return JSON.stringify(value);
      if (type === "BLOCK_FOLDED" && /(?:^|\n)[ \t]+\n/u.test(value))
        return stringify(
          item,
          {
            ...context,
            options: { ...context.options, blockQuote: "literal" },
          },
          ...rest,
        );
    }
    return stringify(item, context, ...rest);
  };

export const yamlStringTag = (tag: Tags[number]): Tags[number] =>
  typeof tag !== "string" &&
  tag.tag === "tag:yaml.org,2002:str" &&
  tag.stringify !== undefined
    ? { ...tag, stringify: preserveYamlString(tag.stringify) }
    : tag;
