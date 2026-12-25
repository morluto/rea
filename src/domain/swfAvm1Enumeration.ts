import type { BinaryReader } from "./binaryContainer.js";
import { ScriptStop } from "./swfScriptExpressions.js";

const storeKey = [0x87, 1, 0, 0];
const pushNull = [0x96, 1, 0, 2];
const jumpIfEqual = [0x49, 0x9d, 2, 0];
const keyTest = Buffer.from([...storeKey, ...pushNull, ...jumpIfEqual]);

const drainKeys = Buffer.from([
  ...pushNull,
  0x49,
  0x12,
  0x9d,
  2,
  0,
  0xf5,
  0xff,
]);

export const readAvm1Enumeration = (
  reader: BinaryReader,
  step: number,
  end: number,
) => {
  const stop = (): never => {
    throw new ScriptStop("unsupported", step - 1);
  };
  const binding = step + keyTest.length + 2;
  if (
    binding > end ||
    !reader.range(step, keyTest.length, "key test").equals(keyTest)
  )
    return stop();

  const exit = binding + reader.i16(binding - 2);
  if (exit > end || binding + 3 > exit || reader.u8(binding) !== 0x96)
    return stop();
  const size = reader.u16(binding + 1);
  const define = binding + 3 + size;
  if (
    size < 4 ||
    define + 6 > exit ||
    reader.u8(define - 2) !== 4 ||
    reader.u8(define - 1) !== 0 ||
    reader.u8(define) !== 0x3c
  )
    return stop();
  const drain = exit - drainKeys.length;
  const cleanup =
    drain >= define + 6 &&
    reader.range(drain, drainKeys.length, "key cleanup").equals(drainKeys)
      ? drain
      : undefined;
  const back = (cleanup ?? exit) - 5;
  if (
    reader.u8(back) !== 0x99 ||
    reader.u16(back + 1) !== 2 ||
    back + 5 + reader.i16(back + 3) !== step
  )
    return stop();
  return {
    binding,
    back,
    cleanup,
    key: reader.range(binding + 3, size - 2, "key name"),
    body: define + 1,
    exit,
  };
};
