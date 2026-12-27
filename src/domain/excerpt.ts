import { splitsSurrogatePair } from "../kernel/hasUnpairedSurrogate.js";

declare const excerptBrand: unique symbol;

export type ExcerptText = string & { readonly [excerptBrand]: true };

export type NotExcerpt<T extends string> = T extends ExcerptText ? never : T;

export const excerptText = (text: string): ExcerptText => text as ExcerptText;

export const ellipsisExcerpt = (text: string, maximum: number): ExcerptText =>
  formattedEllipsisExcerpt(text, maximum);

export const formattedEllipsisExcerpt = (
  text: string,
  maximum: number,
  format: (prefix: string) => string = (prefix) => prefix,
): ExcerptText =>
  text.length <= maximum
    ? excerptText(format(text))
    : excerptText(`${format(text.slice(0, excerptEnd(text, maximum)))}…`);

export const quotedExcerpt = (text: string, maximum: number): ExcerptText =>
  text.length <= maximum
    ? excerptText(JSON.stringify(text))
    : excerptText(
        `${JSON.stringify(text.slice(0, excerptEnd(text, maximum)))}… (${String(text.length)} UTF-16 code units)`,
      );

export const excerptEnd = (text: string, maximum: number): number =>
  splitsSurrogatePair(text, maximum) ? maximum - 1 : Math.max(0, maximum);
