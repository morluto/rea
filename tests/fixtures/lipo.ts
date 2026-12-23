import { parseLipoOutputResult } from "../../src/domain/apple/lipo.js";

export const parseLipoFixture = (output: string, operandPath?: string) => {
  const parsed = parseLipoOutputResult(output, operandPath);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};
