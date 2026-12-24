import { parse, parseExpression } from "@babel/parser";
import type * as t from "@babel/types";

export interface ModuleHelperPattern {
  readonly body: t.Node;
  readonly reads: readonly (readonly string[])[];
  readonly builtinOnly: boolean;
  readonly defaultOnly?: true;
  readonly returnsMarkedInput?: true;
  readonly iteratesArrays?: true;
}

const builtinHelper = (
  source: string,
  reads: ModuleHelperPattern["reads"] = [],
): ModuleHelperPattern => ({
  body: parseExpression(source),
  reads,
  builtinOnly: true,
});

const moduleHelper = (source: string): ModuleHelperPattern => ({
  ...builtinHelper(source),
  builtinOnly: false,
});

const markedInputHelper = (
  source: string,
  reads?: ModuleHelperPattern["reads"],
): ModuleHelperPattern => ({
  ...builtinHelper(source, reads),
  returnsMarkedInput: true,
});

const arrayIterationHelper = (source: string): ModuleHelperPattern => ({
  ...builtinHelper(source),
  iteratesArrays: true,
});

export const TYPESCRIPT_HELPER_NAMES: ReadonlySet<string> = new Set([
  "__createBinding",
  "__importDefault",
  "__importStar",
  "__setModuleDefault",
]);

const TYPESCRIPT_READS = [
  ["Object", "defineProperty"],
  ["Object", "getOwnPropertyDescriptor"],
  ["Object", "getOwnPropertyNames"],
  ["Object", "hasOwnProperty"],
  ["Object", "prototype", "hasOwnProperty", "call"],
];

const toEsm = (keepsNamespace: string, enumerable = "true"): string =>
  `(mod, isNodeMode, target) => (
    target = mod != null ? __create(__getProtoOf(mod)) : {},
    __copyProps(isNodeMode || !mod || ${keepsNamespace}
      ? __defProp(target, "default", {value: mod, enumerable: ${enumerable}}) : target, mod)
  )`;

const importStar = (hasOwnProperty: string): string => `function (mod) {
  if (mod && mod.__esModule) return mod;
  var result = {};
  if (mod != null) for (var k in mod)
    if (k !== "default" && ${hasOwnProperty}.call(mod, k)) __createBinding(result, mod, k);
  __setModuleDefault(result, mod);
  return result;
}`;

const BABEL_WILDCARD_BODY = `(obj) {
  if (obj && obj.__esModule) {
    return obj;
  } else {
    var newObj = {};
    if (obj != null) {
      for (var key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
          var desc = Object.defineProperty && Object.getOwnPropertyDescriptor ? Object.getOwnPropertyDescriptor(obj, key) : {};
          if (desc.get || desc.set) {
            Object.defineProperty(newObj, key, desc);
          } else {
            newObj[key] = obj[key];
          }
        }
      }
    }
    newObj.default = obj;
    return newObj;
  }
}`;
const BABEL_WILDCARD_DECLARATION = `function _interopRequireWildcard${BABEL_WILDCARD_BODY}`;
const BABEL_WILDCARD_READS: ModuleHelperPattern["reads"] = [
  ["Object", "defineProperty"],
  ["Object", "getOwnPropertyDescriptor"],
  ["Object", "prototype", "hasOwnProperty", "call"],
];

const declaredHelper = (
  source: string,
  reads: ModuleHelperPattern["reads"] = [],
): ModuleHelperPattern => ({
  body: parse(source, { sourceType: "module" }).program.body[0]!,
  reads,
  builtinOnly: true,
});

export const MODULE_WRAPPERS: readonly ModuleHelperPattern[] = [
  moduleHelper(toEsm('!mod.__esModule || !__hasOwnProp.call(mod, "default")')),
  builtinHelper(toEsm("!mod.__esModule")),
  builtinHelper(toEsm("!mod.__esModule", "!0")),
  markedInputHelper(
    importStar("Object.prototype.hasOwnProperty"),
    TYPESCRIPT_READS,
  ),
  markedInputHelper(importStar("Object.hasOwnProperty"), [
    ...TYPESCRIPT_READS,
    ["Object", "hasOwnProperty", "call"],
    ["Object", "__proto__", "hasOwnProperty", "call"],
    ["Function", "prototype", "hasOwnProperty", "call"],
    ["Function", "prototype", "__proto__", "hasOwnProperty", "call"],
  ]),
  declaredHelper(BABEL_WILDCARD_DECLARATION, BABEL_WILDCARD_READS),
  markedInputHelper(
    `(function () {
      var ownKeys = function (o) {
        ownKeys = Object.getOwnPropertyNames || function (from) {
          var ar = [];
          for (var key in from)
            if (Object.prototype.hasOwnProperty.call(from, key)) ar[ar.length] = key;
          return ar;
        };
        return ownKeys(o);
      };
      return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++)
          if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
      };
    })()`,
    TYPESCRIPT_READS,
  ),
  {
    ...markedInputHelper(`function (mod) {
      return (mod && mod.__esModule) ? mod : {"default": mod};
    }`),
    defaultOnly: true,
  },
];

const createBinding = (define: string): string => `Object.create
  ? (function (o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    ${define}
  })
  : (function (to, from, key, name) {
    if (name === undefined) name = key;
    to[name] = from[key];
  })`;

export const MODULE_HELPER_PARTS: Readonly<
  Record<string, readonly ModuleHelperPattern[]>
> = {
  __copyProps: [
    moduleHelper(`(to, from, except, desc) => {
      if (from && typeof from === "object" || typeof from === "function")
        for (var keys = __getOwnPropNames(from), i = 0, n = keys.length, key; i < n; i++) {
          key = keys[i];
          if (!__hasOwnProp.call(to, key) && key !== except)
            __defProp(to, key, {
              get: ((k) => from[k]).bind(null, key),
              enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
            });
        }
      return to;
    }`),
    arrayIterationHelper(
      `(to, from, except, desc) => {
        if (from && typeof from === "object" || typeof from === "function")
          for (let key of __getOwnPropNames(from))
            if (!__hasOwnProp.call(to, key) && key !== except)
              __defProp(to, key, {
                get: () => from[key],
                enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
              });
        return to;
      }`,
    ),
    arrayIterationHelper(
      `(to, from, except, desc) => {
        if (from && typeof from == "object" || typeof from == "function")
          for (let key of __getOwnPropNames(from))
            !__hasOwnProp.call(to, key) && key !== except &&
              __defProp(to, key, {
                get: () => from[key],
                enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable
              });
        return to;
      }`,
    ),
    arrayIterationHelper(
      `(to, from, except, desc) => {
        if (from && typeof from === "object" || typeof from === "function")
          for (let key of __getOwnPropNames(from))
            if (!__hasOwnProp.call(to, key) && key !== except) {
              desc = __getOwnPropDesc(from, key);
              __defProp(to, key, {
                get: desc && desc.get && !desc.configurable ? desc.get : () => from[key],
                enumerable: !desc || desc.enumerable
              });
            }
        return to;
      }`,
    ),
  ],
  __createBinding: [
    builtinHelper(
      createBinding(`var desc = Object.getOwnPropertyDescriptor(m, k);
        if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
          desc = {enumerable: true, get: function () { return m[k]; }};
        }
        Object.defineProperty(o, k2, desc);`),
    ),
    builtinHelper(
      createBinding(
        "Object.defineProperty(o, k2, {enumerable: true, get: function () { return m[k]; }});",
      ),
    ),
  ],
  __setModuleDefault: [
    builtinHelper(`Object.create
      ? (function (o, v) {
        Object.defineProperty(o, "default", {enumerable: true, value: v});
      })
      : function (to, value) {
        to["default"] = value;
      }`),
  ],
};
