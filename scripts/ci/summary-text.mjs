export const summaryTextLine = (value) => value.replace(/\r?\n|\r/gu, " ");

export const summaryCell = (value) =>
  summaryTextLine(value).replaceAll("\\", "\\\\").replaceAll("|", "\\|");
