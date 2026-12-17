import vm from "node:vm";
import {
  V8_CODE_CACHE_HEADER_BYTES,
  V8_CODE_CACHE_NARROW_HEADER_BYTES,
} from "../domain/v8/v8CodeCache.js";

export const v8CodeCacheFixture = (
  source = "function add(a, b) { return a + b; } add(1, 2);",
): Buffer =>
  new vm.Script(source, { produceCachedData: true }).createCachedData();

export const withSyntheticNarrowHeader = (wide: Buffer): Buffer =>
  Buffer.concat([
    wide.subarray(0, V8_CODE_CACHE_NARROW_HEADER_BYTES),
    wide.subarray(V8_CODE_CACHE_HEADER_BYTES),
  ]);

/** Byte range of the wide header's fifth word, which V8 8.8 through 11.7 do not write. */
const BUILD_CONSTANT_WORD = { start: 16, end: 20 } as const;

export const withSyntheticLegacyHeader = (wide: Buffer): Buffer =>
  Buffer.concat([
    wide.subarray(0, BUILD_CONSTANT_WORD.start),
    wide.subarray(BUILD_CONSTANT_WORD.end, V8_CODE_CACHE_NARROW_HEADER_BYTES),
    wide.subarray(V8_CODE_CACHE_HEADER_BYTES),
  ]);

export const v8FunctionCodeCacheFixture = (source = "return 1 + 2;"): Buffer =>
  vm.compileFunction(source, [], { produceCachedData: true }).cachedData ??
  Buffer.alloc(0);

export const withHeaderWord = (
  cache: Buffer,
  index: number,
  value: number,
): Buffer => {
  const copy = Buffer.from(cache);
  copy.writeUInt32LE(value >>> 0, index * 4);
  return copy;
};
