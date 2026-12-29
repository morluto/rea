import { deflateSync } from "node:zlib";
import { encodeLzmaBlock } from "./lzmaBlock.js";

export const swfTag = (
  code: number,
  bytes: Buffer = Buffer.alloc(0),
): Buffer => {
  const long = bytes.length >= 63;
  const header = Buffer.alloc(long ? 6 : 2);
  header.writeUInt16LE((code << 6) | (long ? 63 : bytes.length));
  if (long) header.writeInt32LE(bytes.length, 2);
  return Buffer.concat([header, bytes]);
};

export const swfMovie = (
  tags: readonly Buffer[],
  signature = "FWS",
): Buffer => {
  const rectAndFrames = Buffer.from([0x36, 0xca, 0x7c, 0xa8, 0x80, 24, 1, 0]);
  const body = Buffer.concat([rectAndFrames, ...tags, swfTag(0)]);
  const header = Buffer.alloc(8);
  header.write(signature);
  header[3] = 13;
  header.writeUInt32LE(header.length + body.length, 4);
  if (signature === "ZWS") {
    const raw = encodeLzmaBlock(body);
    const size = Buffer.alloc(4);
    size.writeUInt32LE(raw.length - 5);
    return Buffer.concat([header, size, raw]);
  }
  return Buffer.concat([
    header,
    signature === "CWS" ? deflateSync(body) : body,
  ]);
};

export const swfBinaryData = (id: number, bytes: Buffer): Buffer => {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(id);
  return swfTag(87, Buffer.concat([header, bytes]));
};

const abcLocalCount = (count: number) => {
  const bytes = [];
  while (count >= 128) {
    bytes.push((count & 0x7f) | 0x80);
    count >>>= 7;
  }
  return [...bytes, count];
};

export const traceAbc = (
  code: readonly number[] = [0xd0, 0x30, 0x5d, 1, 0x2c, 2, 0x4f, 1, 1, 0x47],
  {
    withClass = false,
    extraMethods = 0,
    instanceHeader = [1, 0, 0, 0],
    scriptTable,
    instanceTraits = [0],
    classTraits = [0],
    exceptions = [0],
    bodyTraits = [0],
    secondBody,
    constantPool,
    signature = [0, 0, 0, 0],
    locals = 1,
    maxStack = 2,
    maxScope = 1,
    initialScope = 0,
    bodyIndex = 0,
  }: {
    withClass?: boolean;
    extraMethods?: number;
    instanceHeader?: readonly number[];
    scriptTable?: readonly number[];
    exceptions?: number[];
    bodyTraits?: readonly number[];
    secondBody?: readonly number[];
    constantPool?: readonly number[];
    signature?: readonly number[];
    locals?: number;
    maxStack?: number;
    maxScope?: number;
    initialScope?: number;
    bodyIndex?: number;
    instanceTraits?: number[];
    classTraits?: number[];
  } = {},
): Buffer => {
  const pools = constantPool ?? [
    1,
    1,
    1,
    3,
    5,
    ...Buffer.from("trace"),
    5,
    ...Buffer.from("hello"),
    2,
    22,
    0,
    1,
    2,
    7,
    1,
    1,
  ];
  const method = [0, 0, 0, 0];
  const methods = withClass
    ? [
        3 + extraMethods,
        ...signature,
        ...Array.from({ length: 2 + extraMethods }, () => method).flat(),
      ]
    : secondBody
      ? [2, ...signature, ...method]
      : [1, ...signature];
  const instances = withClass
    ? [1, ...instanceHeader, 0, ...instanceTraits, 1, ...classTraits]
    : [0];
  const script = scriptTable ?? [1, withClass ? 2 : 0, 0];
  const body = [
    secondBody ? 2 : 1,
    bodyIndex,
    maxStack,
    ...abcLocalCount(locals),
    initialScope,
    maxScope,
    code.length,
    ...code,
    ...exceptions,
    ...bodyTraits,
  ];
  if (secondBody)
    body.push(1, 2, 1, 0, 1, secondBody.length, ...secondBody, 0, 0);
  return Buffer.from([
    16,
    0,
    46,
    0,
    ...pools,
    ...methods,
    0,
    ...instances,
    ...script,
    ...body,
  ]);
};

export const catalogAbc = (): Buffer => {
  const words = [
    "Catalog",
    "Object",
    "select",
    "Boolean",
    "int",
    "void",
    "flag",
  ];
  const names = [1, 2, 3, 4, 5, 6];
  const pools = [
    1,
    1,
    1,
    words.length + 1,
    ...words.flatMap((word) => [word.length, ...Buffer.from(word)]),
    2,
    0x16,
    0,
    1,
    names.length + 1,
    ...names.flatMap((word) => [7, 1, word]),
  ];
  const init = [0, 6, 0, 0];
  const select = [1, 5, 4, 0, 0x80, 7];
  const instance = [1, 2, 1, 0, 0, 1, 3, 1, 0, 3];
  const script = [2, 1, 1, 4, 1, 0];
  const body = (
    index: number,
    stack: number,
    locals: number,
    scope: number,
    maxScope: number,
    code: number[],
  ) => [index, stack, locals, scope, maxScope, code.length, ...code, 0, 0];
  const pushThis = [0xd0, 0x30];
  const createClass = [0x64, 0x60, 2, 0x30, 0x60, 2, 0x58, 0, 0x1d, 0x68, 1];
  const choose = [0xd1, 0x12, 6, 0, 0, 0x24, 1, 0x10, 2, 0, 0, 0x24, 2, 0x48];
  return Buffer.from([
    16,
    0,
    46,
    0,
    ...pools,
    4,
    ...init,
    ...init,
    ...init,
    ...select,
    0,
    1,
    ...instance,
    1,
    0,
    1,
    ...script,
    4,
    ...body(0, 1, 1, 3, 4, [...pushThis, 0xd0, 0x49, 0, 0x47]),
    ...body(1, 1, 1, 2, 3, [...pushThis, 0x47]),
    ...body(2, 2, 1, 0, 2, [...pushThis, ...createClass, 0x47]),
    ...body(3, 1, 2, 3, 4, [...pushThis, ...choose]),
  ]);
};

export const inferredSource = (...lines: string[]) => ({
  status: "inferred",
  source: lines.join("\n"),
});
