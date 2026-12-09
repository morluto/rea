const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Validate the day of an already parsed Gregorian date. */
export const isGregorianCalendarDay = (
  year: number,
  month: number,
  day: number,
): boolean => {
  const days = MONTH_DAYS[month - 1] ?? 0;
  const leapDay =
    month === 2 && year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return day >= 1 && day <= days + Number(leapDay);
};
