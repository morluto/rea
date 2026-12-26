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

export const V8_CODE_CACHE_ELECTRON_CAPTURES = {
  "Electron 45.8.2, V8 15.6.75.113":
    "1gbewP/S8BqW7tyMPc/RdBCHRLkAxtSxmviNXx1O+JmSxeo5lQNHLOmKFXGGtAlu6AAAAAAAAAABMFEeAywH3QEfYAgAAAABCAd5Dx4EBCIDEAfhAWIGAAAAAgQLABsMAAAiB20RIgdxEWMIAAAAAQAAAAAAAAANAte7YP7///8BIAc5AWRAMAAgAAAAAAAAAAAAAAAABgAAAEVg/v///wfJAgFQB70PCAABJFBnZhTHdhcAAABldmFsbWFjaGluZS48YW5vbnltb3VzPgBhAAAAAAAAAABAYgQAAAAAAAAAIgEAAEBgAAAAAEABDFdgAQAAABgEAEBgUAAAAIEAW0BlAAABAAAAAgAAEAAEAAAAAK0fAAAAAAAACwoKCgoK",
  "Electron 46.0.0-alpha.5, V8 15.8.62":
    "ygbewKq8fDIDAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFkRXkDrBT9x8AAAAEAAAAAAAAAAAAAAAAADB+EBLB9gCAAAACQUIgMH5QEQYgYAAAACBAsAGwwAACIHYREiB2URYwgAAAABAAAAAAAAAA0C17sLCgoKCgoBUR4jAGD+////AQc5ASBkQDAAIAAAAAAAAAAAAAAAAAYAAABFYP7///8HxQIBB7EPCAABUCRnXiMOVBcAAABldmFsbWFjaGluZS48YW5vbnltb3VzPgBhAAAAAAAAAABAYgQAAAAAAAAAHAEAAEBgAAAAAEABVwxgAQAAABgEAEBgUAAAADEAW0BlAAABAAAAAgAAEAAEAAAAAIQgAAAAAAAACwEHaQ8eIwALCwoKCg==",
  "Electron 46.0.0-beta.7, V8 16.0.141.27":
    "tQbewPAAAABAAAAA6GH2C5bu3Iw9z9F0EIdEuQDG1LGa+I1fHU74mZLF6jmVA0csWRFeQIKsUjQAAAAAAAAAAAADB9kBLB9gCAAAACQUIgMH3QEQYgYAAAACBAsAGwwAACIHMREiBzURYwgAAAABAAAAAAAAAA0C17sLCgoKCgoBUSMAYP7///8BBzUBIGRAMAAgAAAAAAAAAAAAAAAABgAAAEVg/v///we5AgEHjQ8IAAFQJGci4HzGFwAAAGV2YWxtYWNoaW5lLjxhbm9ueW1vdXM+AGIAAAAAAAAAAAQAAABgAAAAAGAQAQAAQGAAAAAAQAFXDGABAAAAGAQAQGBQAAAAMQBbQGUAAAEAAAACAAAQAAQAAAAA4SEAAAAAAAALAQdFDyMACwsKCgoKCg==",
} as const;

export const V8_CODE_CACHE_CAPTURED_SOURCE = "1+1";

export const v8CodeCacheElectronCapture = (
  producer: keyof typeof V8_CODE_CACHE_ELECTRON_CAPTURES,
): Buffer => Buffer.from(V8_CODE_CACHE_ELECTRON_CAPTURES[producer], "base64");
