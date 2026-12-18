import { isGregorianCalendarDay } from "./gregorianCalendar.js";
import { err, ok, type Result } from "./result.js";

const INTEGER_WHITESPACE =
  "[\\u0000-\\u0020\\u007f\\u2000-\\u200b\\u205f\\u3000]*";
const REAL_WHITESPACE =
  "[\\u0000-\\u0020\\u007f-\\u00a0\\u2000-\\u200b\\u3000\\ufeff]*";
const INTEGER_LITERAL = new RegExp(
  `^${INTEGER_WHITESPACE}(?:([+-])${INTEGER_WHITESPACE})?(?:0[xX]([\\da-fA-F]+)|(\\d+))$`,
  "u",
);
const REAL_LEADING_WHITESPACE = new RegExp(`^${REAL_WHITESPACE}`, "u");

export const parseXmlPlistIntegerLiteral = (
  raw: string,
): bigint | undefined => {
  const match = INTEGER_LITERAL.exec(raw);
  if (match === null) return undefined;

  const magnitude = BigInt(
    match[2] === undefined ? match[3]! : `0x${match[2]}`,
  );
  return match[1] === "-" ? -magnitude : magnitude;
};

export const decodeXmlPlistDateLiteral = (
  raw: string,
): Result<Date, "invalid-literal" | "unrepresentable"> => {
  const match = /^(-?\d+)-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/u.exec(raw);
  if (match === null) return err("invalid-literal");

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    !Number.isSafeInteger(year) ||
    !isGregorianCalendarDay(year, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return err("unrepresentable");

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return Number.isNaN(date.getTime()) ? err("unrepresentable") : ok(date);
};

const fromXmlCodePoint = (value: number): string =>
  value <= 0x10ffff ? String.fromCodePoint(value) : "\ufffd";

export const parseXmlPlistRealLiteral = (
  raw: string,
): Result<number, "invalid-literal" | "unrepresentable"> => {
  const text = raw.replace(
    /<!\[CDATA\[([\s\S]*?)\]\]>|&#(?:x([\da-fA-F]+)|(\d+));|&(amp|lt|gt|apos|quot);/gu,
    (
      _token,
      cdata: string | undefined,
      hex: string | undefined,
      decimal: string | undefined,
      name: string | undefined,
    ) => {
      if (cdata !== undefined) return cdata;
      if (hex !== undefined) return fromXmlCodePoint(Number.parseInt(hex, 16));
      if (decimal !== undefined)
        return fromXmlCodePoint(Number.parseInt(decimal, 10));
      return name === "amp"
        ? "&"
        : name === "lt"
          ? "<"
          : name === "gt"
            ? ">"
            : name === "apos"
              ? "'"
              : '"';
    },
  );
  if (text.length <= 9) {
    switch (text.toLowerCase()) {
      case "nan":
        return ok(Number.NaN);
      case "+infinity":
      case "infinity":
      case "+inf":
      case "inf":
        return ok(Number.POSITIVE_INFINITY);
      case "-infinity":
      case "-inf":
        return ok(Number.NEGATIVE_INFINITY);
    }
  }

  const numericText = text.replace(REAL_LEADING_WHITESPACE, "");
  if (
    !/^[+-]?(?:(?:\d+(?:\.\d*)?)|(?:\.\d+))(?:[eE][+-]?\d+)?$/u.test(
      numericText,
    )
  )
    return err("invalid-literal");
  const value = Number(numericText);
  return Number.isFinite(value) ? ok(value) : err("unrepresentable");
};
