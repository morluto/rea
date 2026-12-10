/** Whether the requested range is inside the buffer. */
export const rangeFits = (bytes: Buffer, offset: number, length: number) =>
  Number.isSafeInteger(offset) &&
  Number.isSafeInteger(length) &&
  offset >= 0 &&
  length >= 0 &&
  offset <= bytes.length - length;
