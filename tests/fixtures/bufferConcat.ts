/** Join fixture fragments into the bytes a reader is handed. */
export const concatBytes = (...parts: readonly Buffer[]): Buffer =>
  Buffer.concat(parts);
