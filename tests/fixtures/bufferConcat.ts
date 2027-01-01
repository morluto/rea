export const concatBytes = (...parts: readonly Buffer[]): Buffer =>
  Buffer.concat(parts);
