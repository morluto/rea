import { isGregorianCalendarDay } from "./gregorianCalendar.js";

const TIME_FORMS = {
  0x17: {
    label: "UTCTime",
    layout: "YYMMDDHHMMSSZ",
    form: /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u,
  },
  0x18: {
    label: "GeneralizedTime",
    layout: "YYYYMMDDHHMMSSZ",
    form: /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/u,
  },
} as const;

export type Asn1TimeTag = keyof typeof TIME_FORMS;

export const isAsn1TimeTag = (tag: number): tag is Asn1TimeTag =>
  tag === 0x17 || tag === 0x18;

export type Asn1Time =
  | { readonly status: "decoded"; readonly iso8601: string }
  | {
      readonly status: "invalid-form";
      readonly label: string;
      readonly layout: string;
    }
  | { readonly status: "invalid-calendar"; readonly label: string };

export const decodeAsn1Time = (tag: Asn1TimeTag, text: string): Asn1Time => {
  const { label, layout, form } = TIME_FORMS[tag];
  const fields = form.exec(text)?.slice(1);
  if (fields === undefined) return { status: "invalid-form", label, layout };
  const [year = 0, month = 0, day = 0, hour = 24, minute = 60, second = 60] =
    fields.map(Number);
  const fullYear = tag === 0x17 ? year + (year < 50 ? 2000 : 1900) : year;
  if (
    !isGregorianCalendarDay(fullYear, month, day) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return { status: "invalid-calendar", label };
  return {
    status: "decoded",
    iso8601: `${String(fullYear).padStart(4, "0")}-${fields.slice(1, 3).join("-")}T${fields.slice(3).join(":")}Z`,
  };
};
