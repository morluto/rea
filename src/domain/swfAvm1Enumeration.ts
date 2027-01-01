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

const keyBinding = (reader: BinaryReader, binding: number, exit: number) => {
  if (binding + 3 > exit || reader.u8(binding) !== 0x96) return;
  const size = reader.u16(binding + 1);
  const define = binding + 3 + size;
  if (
    size < 2 ||
    define >= exit ||
    reader.u8(define - 2) !== 4 ||
    reader.u8(define - 1) !== 0
  )
    return;
  if (size >= 4 && reader.u8(define) === 0x3c)
    return {
      key: reader.range(binding + 3, size - 2, "key name"),
      body: define + 1,
    };
  if (
    size === 2 &&
    define + 5 <= exit &&
    reader.u8(define) === 0x87 &&
    reader.u16(define + 1) === 1 &&
    reader.u8(define + 3) !== 0 &&
    reader.u8(define + 4) === 0x17
  )
    return { key: reader.u8(define + 3), body: define + 5 };
  return;
};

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
  if (exit > end) return stop();
  const target = keyBinding(reader, binding, exit);
  if (!target || target.body + 5 > exit) return stop();
  const drain = exit - drainKeys.length;
  const cleanup =
    drain >= target.body + 5 &&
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
    ...target,
    exit,
  };
};
