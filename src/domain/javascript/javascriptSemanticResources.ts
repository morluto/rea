import * as t from "@babel/types";
import { knownCoverage } from "../coverageAccumulator.js";
import { rejectsSemanticEventListener } from "./javascriptSemanticAsyncEffects.js";

import {
  BUILTIN_RESOURCE_SPECIFIERS,
  BUILTIN_RESOURCE_METHODS,
  builtinResourceReleases,
  type BuiltinResourceReleaseMember,
} from "./javascriptBuiltinResourceMethods.js";
import type {
  JavaScriptSemanticCallable,
  JavaScriptSemanticResourceOperation,
} from "./javascriptSemanticIr.js";
import {
  readExactJavaScriptLiteral,
  isNullishJavaScriptSyntax,
  isObjectPrototypeSetter,
  primitiveOwnKeys,
  semanticStaticPropertyName,
  staticJavaScriptTruthiness,
  staticObjectProperty,
  staticObjectPropertyReader,
  staticObjectCopyPropertyReader,
  unwrapJavaScriptExpression,
} from "./javascriptAstValues.js";
import {
  isIntrinsicGlobalReference,
  isUnmodifiedGlobalReference,
} from "./javascriptSemanticGlobalReference.js";
import {
  bindingEffectsConfinedToReceiverCalls,
  bindingMethodMayHaveChanged,
  ambientPathMayObserveAt,
  opaqueCodeMayRebindBinding,
  prototypeMutationMayPrecede,
} from "./javascriptSemanticEffectLog.js";
import { semanticBindingAtRead } from "./javascriptSemanticMutationInitializers.js";
import { semanticPropertyPathKeyMatches } from "./javascriptSemanticPropertyPaths.js";
import {
  resolveSemanticBindingState,
  type JavaScriptSemanticAnalysisState,
  type JavaScriptSemanticBindingState,
  type JavaScriptSemanticMemberEffect,
} from "./javascriptSemanticState.js";
import {
  builtinDataEffectIdentity,
  builtinModuleSlotUnmodified,
  builtinModuleSubtreeUnmodified,
  builtinSharedPrototypeUnmodified,
  dataEffectMemberCallee,
  outerDataEffectBinding,
  requiredModuleChanged,
  traverseDataEffects,
  type DataEffectTraversalContext,
} from "./javascriptSemanticDataEffectHelpers.js";
import {
  BUFFER_ENCODINGS,
  FS_OPEN_FLAGS,
  range,
} from "./javascriptStaticAnalysisHelpers.js";

const RELEASE_METHODS = ["close", "destroy", "end"] as const;

interface ResourceCandidate {
  readonly builtinAuthority?: "candidate";
  readonly node: t.CallExpression | t.OptionalCallExpression;
  readonly specifier: string;
  readonly method: JavaScriptSemanticResourceOperation["method"];
  readonly ownerCallableId: string | null;
  readonly resultBindingId: string | null;
  /** The initial result is the opening Promise; later writes may replace it. */
  readonly resultIsPromise: boolean;
  readonly constructorUncertain?: true;
}

/** Recover built-in filesystem/network acquisition and local release handles. */
export const collectJavaScriptSemanticResources = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): JavaScriptSemanticResourceOperation[] => {
  const context: DataEffectTraversalContext = {
    state,
    callableIds: new Set(callables.map(({ callableId }) => callableId)),
    callableStack: [],
    ancestors: [],
  };
  const acquisitions = collectAcquisitions(program, context)
    .map((candidate): ResourceCandidate =>
      streamOptionsInSecondArgument(candidate) &&
      (!builtinModuleSlotUnmodified(
        "fs",
        [
          candidate.method === "createReadStream"
            ? "ReadStream"
            : "WriteStream",
        ],
        candidate.node,
        state,
      ) ||
        !builtinSharedPrototypeUnmodified(
          "fs",
          [
            candidate.method === "createReadStream"
              ? "FileReadStream"
              : "FileWriteStream",
            "prototype",
          ],
          candidate.node,
          state,
        ) ||
        !builtinModuleSubtreeUnmodified(
          "fs",
          [
            candidate.method === "createReadStream"
              ? "ReadStream"
              : "WriteStream",
            "prototype",
          ],
          candidate.node,
          state,
        ) ||
        // Node lazily captures the stream superclass when fs streams initialize.
        // A replacement before that point can change constructor validation.
        !builtinModuleSubtreeUnmodified(
          "stream",
          [
            candidate.method === "createReadStream" ? "Readable" : "Writable",
            "prototype",
          ],
          candidate.node,
          state,
        ) ||
        // `Readable` and `Writable` both extend `Stream`, so a member installed on
        // that shared ancestor is inherited by the stream Node builds. Measured on
        // Node 24.22.1: with `Stream.prototype.start` defined as a getter returning 0,
        // `createReadStream(p, {start:-1})` returns a handle while the unmutated call
        // throws `ERR_OUT_OF_RANGE`.
        !builtinModuleSubtreeUnmodified(
          "stream",
          ["Stream", "prototype"],
          candidate.node,
          state,
        ) ||
        // The CommonJS root export *is* the constructor, so
        // `const Stream = require("node:stream")` records its mutation at
        // `["prototype", …]` rather than under the named slot. Measured on Node
        // 24.22.1, both spellings construct a handle from `{start:-1}`.
        !builtinModuleSubtreeUnmodified(
          "stream",
          ["prototype"],
          candidate.node,
          state,
        ) ||
        // `Stream` itself extends `EventEmitter`, so a member installed there is
        // inherited too. Node exposes that constructor at two identities, and the
        // CommonJS root export *is* the constructor, so
        // `const EventEmitter = require("node:events")` records its mutation at
        // `["prototype", …]` rather than under the named slot. Measured on Node
        // 24.22.1, both spellings construct a handle from `{start:-1}`.
        !builtinModuleSubtreeUnmodified(
          "events",
          ["EventEmitter", "prototype"],
          candidate.node,
          state,
        ) ||
        !builtinModuleSubtreeUnmodified(
          "events",
          ["prototype"],
          candidate.node,
          state,
        ))
        ? { ...candidate, constructorUncertain: true }
        : candidate,
    )
    .filter(
      (candidate) =>
        !socketPortInFirstArgument(candidate) ||
        (!rejectsSocketLiteralArguments(
          candidate.node,
          candidate.specifier,
          context,
        ) &&
          !rejectsTlsProtocolVersionLiteral(
            candidate.node,
            candidate.specifier,
            context.state,
          ) &&
          !rejectsSocketHostMember(
            candidate.node,
            candidate.specifier,
            context.state,
          ) &&
          (candidate.builtinAuthority === "candidate" ||
            !rejectsSocketPortMember(
              candidate.node,
              candidate.specifier,
              context,
            ))),
    )
    .filter(
      (candidate) =>
        !streamOptionsInSecondArgument(candidate) ||
        candidate.constructorUncertain === true ||
        !rejectsStreamOptionsLiteral(
          candidate.node,
          candidate.method === "createReadStream",
          context,
        ),
    );
  return [
    ...acquisitions.map(immutableAcquisition),
    ...collectReleases(program, context, acquisitions),
  ];
};

/** These expressions have typeof "function", including a class constructor. */
const isFunctionValuedSyntax = (value: t.Node): boolean =>
  t.isFunctionExpression(value) ||
  t.isArrowFunctionExpression(value) ||
  t.isClassExpression(value);

/** Literal kinds Node rejects for both open flags and modes. */
const rejectsFlagOrModeLiteral = (value: t.Node): boolean => {
  return (
    isFunctionValuedSyntax(value) ||
    t.isBigIntLiteral(value) ||
    t.isBooleanLiteral(value) ||
    t.isRegExpLiteral(value) ||
    t.isObjectExpression(value) ||
    t.isArrayExpression(value) ||
    (t.isUnaryExpression(value) &&
      t.isBigIntLiteral(unwrapJavaScriptExpression(value.argument).node))
  );
};

/**
 * File opens require a string, Buffer or URL path. Primitive non-strings and
 * literal strings containing NUL are rejected before a descriptor can exist.
 * Other expressions may still supply a path; streams also have an fd override,
 * so this proof belongs only to open/openSync, not stream constructors.
 */
const rejectsOpenPath = (
  node: t.CallExpression | t.OptionalCallExpression,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const path = node.arguments[0];
  if (path === undefined) return true;
  if (t.isSpreadElement(path)) return false;
  const value = unwrapJavaScriptExpression(path).node;
  if (
    t.isNullLiteral(value) ||
    t.isBooleanLiteral(value) ||
    t.isNumericLiteral(value) ||
    t.isBigIntLiteral(value) ||
    (t.isIdentifier(value) &&
      (value.name === "undefined" ||
        value.name === "NaN" ||
        value.name === "Infinity") &&
      isIntrinsicGlobalReference(value, state, value.name))
  )
    return true;
  // Every unary result except typeof's string is a non-path primitive, or the
  // operand throws first. Neither outcome gives this open call a descriptor.
  if (t.isUnaryExpression(value)) return value.operator !== "typeof";
  const text = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  return text?.includes("\0") ?? false;
};

/**
 * `fs.createReadStream` and `fs.createWriteStream` take their options object in slot 1.
 *
 * Node validates `start`, `end`, `fd`, `highWaterMark` and `encoding` there before it
 * constructs the stream, so a value it rejects throws synchronously and no handle
 * exists. Being a stream, that handle is what the release facts attach to, so a
 * wrongly retained acquisition also invents a teardown.
 */
const streamOptionsInSecondArgument = (
  candidate: Pick<AcquisitionReference, "specifier" | "method">,
): boolean =>
  candidate.specifier === "fs" &&
  (candidate.method === "createReadStream" ||
    candidate.method === "createWriteStream");

/**
 * The number a stream-option member evaluates to, or a marker for the shapes that are
 * not numbers at all.
 *
 * `absent` is a member Node skips; `refused` is a present value whose type Node
 * rejects with `ERR_INVALID_ARG_TYPE`. `undefined` is a value this reader cannot price.
 *
 * The unary arm reuses `unaryOperandNumber`, which already resolves `-`, `+` and `~`
 * chains exactly, so `~0` is `-1` and `~-1` is `0` rather than the operand's magnitude.
 * `!`, `typeof` and `delete` yield a boolean or a string, which Node refuses.
 */
type StreamMemberValue =
  | { readonly kind: "absent" }
  | { readonly kind: "refused" }
  | { readonly kind: "number"; readonly value: number }
  | undefined;

/**
 * The BigInt literal a `+`/`-`/`~` chain ends at, or `undefined`.
 *
 * `-(-1n)` and `~0n` are still BigInts, so a member that accepts only numbers refuses
 * them just as it refuses `-1n`. `unaryOperandNumber` cannot price that operand, which is
 * why the chain is read here instead of only its immediate argument.
 */
const unaryBigIntOperand = (
  value: t.UnaryExpression,
): bigint | "throws" | undefined => {
  // Walk to the innermost caller before applying the operators outward, because `~0n` is
  // `-1n` and `~-1n` is `0n`: reading only the literal's digits swaps truthy for falsy.
  const chain: t.UnaryExpression[] = [];
  let current: t.Node = value;
  let literal: t.BigIntLiteral | undefined;
  for (let depth = 0; depth < 8; depth += 1) {
    const node: t.Node = unwrapJavaScriptExpression(current).node;
    if (t.isBigIntLiteral(node)) {
      literal = node;
      break;
    }
    if (!t.isUnaryExpression(node) || !["+", "-", "~"].includes(node.operator))
      return undefined;
    chain.push(node);
    current = node.argument;
  }
  if (literal === undefined) return undefined;
  let result = BigInt(String(literal.value).replace(/_/gu, ""));
  for (const operator of chain.reverse()) {
    // Unary `+` on a BigInt throws a TypeError, so the call never reaches a handle.
    if (operator.operator === "+") return "throws";
    result = operator.operator === "-" ? -result : ~result;
  }
  return result;
};

const streamMemberValue = (
  value: t.Node,
  context: DataEffectTraversalContext,
): StreamMemberValue => {
  if (isAbsentOptionValue(value, context.state)) return { kind: "absent" };
  if (t.isNumericLiteral(value)) return { kind: "number", value: value.value };
  if (t.isUnaryExpression(value)) {
    if (
      value.operator === "!" ||
      value.operator === "typeof" ||
      value.operator === "delete"
    )
      return { kind: "refused" };
    // A unary operator over a BigInt literal is still a BigInt, which Node refuses
    // before a handle exists. `unaryOperandNumber` cannot read that operand, so
    // without this the member would stay undecided and keep the acquisition.
    if (unaryBigIntOperand(value) !== undefined) return { kind: "refused" };
    const number = unaryOperandNumber(value, context, 0);
    return number === undefined ? undefined : { kind: "number", value: number };
  }
  if (
    t.isIdentifier(value) &&
    (value.name === "NaN" || value.name === "Infinity")
  )
    return isUnmodifiedGlobalReference(value, context.state, value.name)
      ? {
          kind: "number",
          value: value.name === "NaN" ? Number.NaN : Number.POSITIVE_INFINITY,
        }
      : undefined;
  // Every remaining exactly readable value is a type Node refuses for these members.
  // A method written in shorthand reaches this reader as an `ObjectMethod`, and a class
  // expression has the same runtime type as a function: measured on Node 24.22.1,
  // `createReadStream(p, {start(){}})`, `{start: function(){}}` and `{start: class{}}`
  // all throw `ERR_INVALID_ARG_TYPE`.
  if (
    t.isStringLiteral(value) ||
    t.isTemplateLiteral(value) ||
    t.isBooleanLiteral(value) ||
    t.isBigIntLiteral(value) ||
    t.isObjectExpression(value) ||
    t.isNewExpression(value) ||
    t.isObjectMethod(value) ||
    t.isArrayExpression(value) ||
    t.isFunctionExpression(value) ||
    t.isArrowFunctionExpression(value) ||
    t.isClassExpression(value) ||
    t.isRegExpLiteral(value) ||
    // `import.meta` is always an object in a module, so a numeric member rejects it just
    // as it rejects a literal object. `fd` is the exception and is handled by its caller.
    (t.isMetaProperty(value) && value.meta.name === "import")
  )
    return { kind: "refused" };
  return undefined;
};

/**
 * Whether an options literal has a member that runs code when Node copies it.
 *
 * Node enumerates the literal's own keys and copies them in declaration order, so a
 * getter listed before a plain member can replace that member's value before it is
 * read. Measured on Node 24.22.1, `createReadStream(p, {get reset(){this.start=0},
 * start:-1})` constructs a stream while the same literal without the getter throws
 * `ERR_OUT_OF_RANGE`, so the getter's presence makes every other member undecided.
 *
 * A computed string key does not help: `{get ["reset"](){this.start=0}, start:-1}`
 * also constructs a stream, because the key is materialised when the literal is
 * created and then enumerated like any other. So every getter counts, computed or not.
 *
 * A `set` accessor is not read during the copy and a plain method is not invoked, so
 * neither affects a later member.
 */
const optionsHasEagerAccessor = (object: t.ObjectExpression): boolean =>
  object.properties.some(
    (property) => t.isObjectMethod(property) && property.kind === "get",
  );

/**
 * Whether a stream's options object provably throws before the handle exists.
 *
 * Measured on Node 24.22.1. Each member has its own check, and the bounds differ:
 *
 * - `start`: an integer in `[0, Number.MAX_SAFE_INTEGER]`, so `Infinity` is out of
 *   range here. `-0` is zero, so the sign alone does not decide.
 * - `end`: the same range plus `Infinity`, which Node reads as "read to the end". A
 *   write stream ignores `end` entirely, so `createWriteStream(p, {end: -1})` still
 *   creates a handle and the `start > end` ordering check does not apply there.
 * - `fd`: an integer in `[0, 2_147_483_647]`, the signed 32-bit range.
 * - `highWaterMark`: a non-negative integer with no upper bound — `1e21` is accepted
 *   while `Infinity` is not.
 * - `encoding`: a nullish or otherwise falsy value is skipped, so only a truthy
 *   literal is decided, and a string must be one `Buffer` accepts.
 *
 * For `start`, `end` and `fd`, a string, boolean, BigInt, object, array, function or
 * regular expression throws `ERR_INVALID_ARG_TYPE`; `null` is present there while
 * `fd` and `highWaterMark` treat it as absent. A member this reader cannot price, and
 * an options expression that is not an object literal, leave the call undecided.
 */
const rejectsStreamOptionsLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  readStream: boolean,
  context: DataEffectTraversalContext,
): boolean => {
  // A spread before the options slot shifts the runtime position, so slot 1 is not
  // provably the options object.
  if (t.isSpreadElement(node.arguments[0])) return false;
  const options = node.arguments[1];
  if (options === undefined || t.isSpreadElement(options)) return false;
  const value = unwrapJavaScriptExpression(options).node;
  if (!t.isObjectExpression(value)) return false;
  // A getter anywhere in the literal can replace another member before Node reads it,
  // so no member's declared value is what Node sees.
  if (optionsHasEagerAccessor(value)) return false;
  // Node copies into an ordinary object. An inherited setter may intercept a
  // copied value, so a source-visible prototype change before (or possibly
  // before) this call makes the copied members uncertain.
  if (prototypeMutationMayPrecede(context.state, "Object", node)) return false;
  // Node copies own enumerable keys by assignment. An own __proto__ key, including
  // one supplied by a spread or dynamic key, can install setters on the copy before
  // a later option is assigned. The literal's values then do not prove a rejection.
  if (staticObjectProperty(value, "__proto__").status !== "missing")
    return false;
  const member = (name: string): StreamMemberValue => {
    const read = staticObjectProperty(value, name);
    if (read.status !== "explicit") return undefined;
    const memberValue = unwrapJavaScriptExpression(read.value as t.Node).node;
    if (name === "fd" && t.isNewExpression(memberValue)) return undefined;
    // `import.meta` is the one object `fd` accepts: measured on Node 24.22.1, after
    // `Object.setPrototypeOf(import.meta, handle)` with a real `FileHandle`,
    // `createReadStream(p, {fd: import.meta, autoClose: false})` constructs and reads. That
    // mutation names `import.meta` itself rather than `Object.prototype`, so the recorded
    // object-prototype question cannot see it; the member stays undecided instead of being
    // priced as refused.
    if (name === "fd" && t.isMetaProperty(memberValue)) return undefined;
    // A FileHandle can be the prototype of an object literal, so the literal's
    // shape alone does not prove that Node rejects it as a descriptor.
    if (
      name === "fd" &&
      t.isObjectExpression(memberValue) &&
      staticObjectProperty(memberValue, "__proto__").status !== "missing"
    )
      return undefined;
    // An array or regular-expression literal is normally not a descriptor, but
    // `Object.setPrototypeOf` on `Array.prototype` or `RegExp.prototype` can make it
    // `instanceof FileHandle`. Measured on Node 24.22.1 with a real `FileHandle` as
    // either prototype, `createReadStream(p, {fd: []})` and
    // `createReadStream(p, {fd: /x/})` construct a stream and read from the descriptor.
    if (
      name === "fd" &&
      (t.isArrayExpression(memberValue) || t.isRegExpLiteral(memberValue))
    ) {
      const owner = t.isArrayExpression(memberValue) ? "Array" : "RegExp";
      if (prototypeMutationMayPrecede(context.state, owner, node))
        return undefined;
    }
    return streamMemberValue(memberValue, context);
  };
  const rejectsIndex = (
    name: string,
    max: number,
    nullIsAbsent: boolean,
    unlimited: boolean,
  ): boolean => {
    const read = staticObjectProperty(value, name);
    if (read.status !== "explicit") return false;
    if (t.isNullLiteral(unwrapJavaScriptExpression(read.value as t.Node).node))
      return !nullIsAbsent;
    const found = member(name);
    if (found === undefined || found.kind === "absent") return false;
    if (found.kind === "refused") return true;
    const number = found.value;
    if (unlimited && number === Number.POSITIVE_INFINITY) return false;
    return !Number.isInteger(number) || number < 0 || number > max;
  };
  // `start` and `fd` share the safe-integer range; `end` additionally admits
  // `Infinity`, and only a read stream looks at it at all.
  if (rejectsIndex("start", Number.MAX_SAFE_INTEGER, false, false)) return true;
  if (readStream && rejectsIndex("end", Number.MAX_SAFE_INTEGER, false, true))
    return true;
  if (rejectsIndex("fd", 2_147_483_647, true, false)) return true;
  // No upper bound for a buffer budget, but `Infinity` and a fraction still throw.
  if (rejectsIndex("highWaterMark", Number.POSITIVE_INFINITY, true, false))
    return true;
  // `start` above `end` throws `ERR_OUT_OF_RANGE`. Only a read stream has an `end`,
  // and `Infinity` there is above every readable `start`, so it never trips this.
  if (readStream) {
    const start = member("start");
    const end = member("end");
    if (
      start !== undefined &&
      end !== undefined &&
      start.kind === "number" &&
      end.kind === "number" &&
      Number.isFinite(start.value) &&
      Number.isFinite(end.value) &&
      start.value > end.value
    )
      return true;
  }
  if (
    rejectsStreamEncoding(
      value,
      context,
      readStream,
      streamEncodingValidatorUnmodified(node, context.state),
      streamEncodingDecoderUnmodified(node, context.state),
    )
  )
    return true;
  return false;
};

/**
 * Whether the lazily loaded read-side decoder still resolves to Node's own export.
 *
 * `fs.createReadStream` constructs a `StringDecoder` for the encoding, and the class it
 * captures comes from the `string_decoder` module at first use. Measured on Node 24.22.1
 * with a replaced `StringDecoder` and an admitting `Buffer.isEncoding`,
 * `createReadStream(p, {encoding:"nope"})` returns a handle, while either replacement
 * alone still throws.
 */
const streamEncodingDecoderUnmodified = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  builtinModuleSlotUnmodified(
    "string_decoder",
    ["StringDecoder"],
    node,
    state,
  ) &&
  builtinModuleSubtreeUnmodified(
    "string_decoder",
    ["StringDecoder"],
    node,
    state,
  );

/**
 * Stream option admission consults the mutable Buffer predicate.
 *
 * `Buffer.prototype.constructor` is `Buffer` itself, so a write through that route
 * replaces the same predicate the encoding check calls. Measured on Node 24.22.1, with a
 * named `Buffer as B` import, `B.prototype.constructor.isEncoding = () => true` makes
 * `createWriteStream(p, {encoding:"nope"})` return a handle while the unmutated call
 * throws `ERR_INVALID_ARG_VALUE`. The recorded mutation path is
 * `["Buffer","prototype","constructor","isEncoding"]`, which a prefix-only slot query for
 * `["Buffer","isEncoding"]` never matches, so both routes are consulted.
 */
const streamEncodingValidatorUnmodified = (
  node: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const selected = ["global", "Buffer", "isEncoding"];
  const changed = ambientPathMayObserveAt(state, node, selected, "contents");
  return (
    !changed &&
    builtinModuleSlotUnmodified(
      "buffer",
      ["Buffer", "isEncoding"],
      node,
      state,
    ) &&
    builtinModuleSubtreeUnmodified(
      "buffer",
      ["Buffer", "prototype", "constructor", "isEncoding"],
      node,
      state,
    )
  );
};

/**
 * Truthiness of a stream-option value, including forms the shared reader leaves open.
 *
 * `staticJavaScriptTruthiness` covers literals, but a unary result is also exactly
 * readable here: measured on Node 24.22.1, `!1` is `false` and `~-1` is `0`, both
 * skipped, while `!0`, `~0` and `typeof 1` are truthy and refused. An unshadowed
 * `Infinity` is truthy and `NaN` is falsy, matching their values.
 */
const encodingTruthiness = (
  value: t.Node,
  context: DataEffectTraversalContext,
): boolean | undefined => {
  const shared = staticJavaScriptTruthiness(value);
  if (shared !== undefined) return shared;
  // A shorthand method, a class expression and a regular expression are all objects at
  // runtime, so they are truthy like the function and object literals the shared reader
  // already covers. Measured on Node 24.22.1, `{encoding: /x/}` throws
  // `ERR_INVALID_ARG_VALUE` for both stream methods.
  if (
    t.isObjectMethod(value) ||
    t.isClassExpression(value) ||
    t.isRegExpLiteral(value) ||
    t.isNewExpression(value) ||
    // `import.meta` is always an object in a module. Measured on Node 24.22.1,
    // `createReadStream(p, {encoding: import.meta})` throws `ERR_INVALID_ARG_VALUE`.
    (t.isMetaProperty(value) && value.meta.name === "import")
  )
    return true;
  if (
    t.isIdentifier(value) &&
    (value.name === "NaN" || value.name === "Infinity")
  )
    return isUnmodifiedGlobalReference(value, context.state, value.name)
      ? value.name === "Infinity"
      : undefined;
  if (!t.isUnaryExpression(value)) return undefined;
  // `typeof` is a non-empty string and `void` is `undefined`. A `delete`
  // expression can return either boolean, so its truthiness is unknown.
  if (value.operator === "typeof") return true;
  if (value.operator === "delete") return undefined;
  if (value.operator === "void") return false;
  // `!` over an exactly readable operand is the negation of its truthiness.
  if (value.operator === "!") {
    const operand = encodingTruthiness(
      unwrapJavaScriptExpression(value.argument).node,
      context,
    );
    return operand === undefined ? undefined : !operand;
  }
  // `-`, `+` and `~` chains resolve to a number exactly, so `~0` is `-1` and truthy
  // while `~-1` is `0` and falsy. A non-finite result is truthy except for `NaN`.
  // A `+`/`-` chain over a BigInt literal is a BigInt: `-0n` is falsy like `0n`, and any
  // other value is truthy. Measured on Node 24.22.1, `{encoding: -1n}` throws
  // `ERR_INVALID_ARG_VALUE` while `{encoding: -0n}` is accepted as "not given".
  const bigint = unaryBigIntOperand(value);
  // A unary `+` on a BigInt throws before the member is read, so nothing is constructed;
  // the truthy branch refuses it, which is the same verdict by the other route.
  if (bigint === "throws") return true;
  if (bigint !== undefined) return bigint !== 0n;
  const number = unaryOperandNumber(value, context, 0);
  if (number === undefined) return undefined;
  return number !== 0 && !Number.isNaN(number);
};

/**
 * Whether a stream `encoding` member is one Node's `Buffer` refuses.
 *
 * Node skips the member when it is falsy and otherwise requires a string `Buffer`
 * accepts. Truthiness and the string check are separate questions from the numeric
 * bounds the other members use, so this reads them separately instead of reusing the
 * index rules — a boolean or a unary result can be falsy and therefore skipped.
 *
 * Measured on Node 24.22.1: `0`, `-0`, `""`, `false`, `0n`, `NaN`, `!1` (which is
 * `false`), `~-1` (which is `0`) and a `void` member are all skipped, while `-1`, `1.5`,
 * `Infinity`, `-Infinity`, `{}`, `[]`, `!0`, `typeof 1` and a method all throw
 * `ERR_INVALID_ARG_VALUE`.
 *
 * An interpolated template stays undecided: `` `ut${"f8"}` `` produces a valid encoding,
 * so its shape alone does not prove a throw.
 */
const rejectsStreamEncoding = (
  options: t.ObjectExpression,
  context: DataEffectTraversalContext,
  readStream: boolean,
  validatorUnmodified: boolean,
  decoderUnmodified: boolean,
): boolean => {
  const read = staticObjectProperty(options, "encoding");
  if (read.status !== "explicit") return false;
  const value = unwrapJavaScriptExpression(read.value as t.Node).node;
  if (isAbsentOptionValue(value, context.state)) return false;
  const text = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  if (text !== undefined && text !== null) {
    if (text.length === 0 || BUFFER_ENCODINGS.has(text.toLowerCase()))
      return false;
    // An unknown encoding throws from whichever gate runs first. A write stream has
    // only the `Buffer.isEncoding` check, so replacing that predicate lifts it. A read
    // stream also builds a `StringDecoder`, so it still throws while that decoder is
    // Node's own. Measured on Node 24.22.1: replaced `Buffer.isEncoding` alone still
    // throws `ERR_UNKNOWN_ENCODING` for a read stream, and only both replacements
    // together construct a handle.
    return readStream
      ? validatorUnmodified || decoderUnmodified
      : validatorUnmodified;
  }
  // Fail-closed for the truthy shapes below whenever either gate may have changed.
  if (!validatorUnmodified) return false;
  const truthiness = encodingTruthiness(value, context);
  if (truthiness === undefined) return false;
  // A falsy member never reaches Node's check, whatever its type.
  if (!truthiness) return false;
  // A truthy string was decided by the encoding set above; only a truthy non-string
  // reaches here, and Node refuses every one of those.
  return !t.isStringLiteral(value) && !t.isTemplateLiteral(value);
};

/**
 * `fs.open`/`fs.openSync` validate the flag before touching the filesystem, so
 * a flag Node rejects at the call site throws synchronously and no descriptor
 * exists. Node accepts only a known flag string, a nullish value (which defaults
 * to `"r"`), or a bitmask integer; everything else throws. A computed value may
 * still be valid, so only an exactly readable literal is decided.
 */
const rejectsOpenFlagLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  context: DataEffectTraversalContext,
  callbackForm: boolean,
): boolean => {
  // A spread before the flag slot shifts the runtime position, so argument 1 is
  // not provably the flag. `openSync(...args, "0600")` with
  // `args = [path, "w"]` opens with mode `"0600"`, not with an invalid flag.
  if (t.isSpreadElement(node.arguments[0])) return false;
  const flag = node.arguments[1];
  if (flag === undefined || t.isSpreadElement(flag)) return false;
  const value = unwrapJavaScriptExpression(flag).node;
  // fs.open(path, callback) defaults the flags. Later spreads may all be
  // empty; a fixed third argument is needed to exclude that overload.
  if (
    callbackForm &&
    isFunctionValuedSyntax(value) &&
    node.arguments.every(
      (argument, index) => index < 2 || t.isSpreadElement(argument),
    )
  )
    return false;
  // A no-expression template literal is exactly readable, so it is the same flag
  // string Node receives.
  const flagText = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  if (flagText !== undefined && flagText !== null)
    return !FS_OPEN_FLAGS.has(flagText);
  // A non-integer or out-of-int32 value is not a usable bitmask. The sign alone
  // does not decide: Node accepts some signed bitmasks such as `-2147483648` and
  // rejects others such as `-1`, so an in-range negative is left undecided.
  const bits = staticFlagBits(value, context);
  if (bits !== undefined)
    return (
      bits !== null &&
      (!Number.isInteger(bits) || bits > 2_147_483_647 || bits < -2_147_483_648)
    );
  // `NaN` and `Infinity` are unshadowed globals, and neither is a bitmask; a unary
  // operator over one is the same non-finite number.
  if (isNonFiniteNumber(value, context)) return true;
  // BigInt, boolean, object and array literals all fail Node's flag check. A
  // unary operator over a BigInt literal is a BigInt too.
  return rejectsFlagOrModeLiteral(value);
};

/**
 * The number a literal flag argument evaluates to, or `null` when it evaluates to
 * `undefined`. Returns `undefined` when the value is not exactly readable.
 *
 * `void <expr>` is `undefined`, which Node accepts as the default read flag, so
 * it must never be judged by its operand. `!`, `typeof` and `delete` yield a
 * boolean or a string rather than a bitmask.
 */
const staticFlagBits = (
  value: t.Node,
  context: DataEffectTraversalContext,
  depth = 0,
): number | null | undefined => {
  if (t.isNumericLiteral(value)) return value.value;
  if (!t.isUnaryExpression(value)) return undefined;
  if (value.operator === "void") return null;
  // `!` yields a boolean and `typeof` a string. Neither is a bitmask, so a caller
  // that reads the flag or mode rejects it. This arm is only reachable from the
  // top-level entry: `unaryOperandNumber` never returns one of these as a number.
  if (
    value.operator === "!" ||
    value.operator === "typeof" ||
    value.operator === "delete"
  )
    return Number.NaN;
  // A unary chain resolves through its innermost readable operand, so `~-1` is `0`
  // and `-(-1.5)` is `1.5`. The depth bound keeps a pathological chain from
  // recursing without limit.
  if (depth > 8) return undefined;
  const operand = unwrapJavaScriptExpression(value.argument).node;
  const number = unaryOperandNumber(operand, context, depth + 1);
  if (number === undefined) return undefined;
  if (value.operator === "-") return -number;
  if (value.operator === "+") return number;
  if (value.operator === "~") return ~number;
  return undefined;
};

/**
 * The number an operand of a unary operator evaluates to, or `undefined` when it is
 * not exactly readable.
 *
 * This is separate from `staticFlagBits` because that function answers two different
 * questions: a numeric bitmask, and "this is a boolean or a string rather than a
 * bitmask". The second answer has no number, and a real `NaN` is a number, so they
 * cannot share a return slot. A nested `!`, `typeof` or `delete` therefore stays
 * undecided here: `+!0` is `1` at runtime, but deciding it needs the operand's
 * truthiness rather than a bitmask reading.
 */
const unaryOperandNumber = (
  value: t.Node,
  context: DataEffectTraversalContext,
  depth: number,
): number | undefined => {
  if (depth > 8) return undefined;
  if (t.isNumericLiteral(value)) return value.value;
  if (t.isUnaryExpression(value)) {
    if (
      value.operator === "!" ||
      value.operator === "typeof" ||
      value.operator === "delete" ||
      value.operator === "void"
    )
      return undefined;
    const inner = unaryOperandNumber(
      unwrapJavaScriptExpression(value.argument).node,
      context,
      depth + 1,
    );
    if (inner === undefined) return undefined;
    if (value.operator === "-") return -inner;
    if (value.operator === "+") return inner;
    if (value.operator === "~") return ~inner;
    return undefined;
  }
  return primitiveToNumber(value) ?? nonFiniteGlobalNumber(value, context);
};

/**
 * The number an unshadowed `NaN` or `Infinity` evaluates to, or `undefined` when the
 * operand names neither. A `~` over one is a finite int32, which is why the bitwise
 * result must be computed rather than treated as non-finite.
 */
const nonFiniteGlobalNumber = (
  value: t.Node,
  context: DataEffectTraversalContext,
): number | undefined => {
  if (
    !t.isIdentifier(value) ||
    (value.name !== "NaN" && value.name !== "Infinity") ||
    !isUnmodifiedGlobalReference(value, context.state, value.name)
  )
    return undefined;
  return value.name === "NaN" ? Number.NaN : Number.POSITIVE_INFINITY;
};

/**
 * The number JavaScript's unary coercion produces for an exactly readable
 * non-numeric primitive, or `undefined` when the operand is not one. `-true` is
 * `-1` and `+"bad"` is `NaN`, so neither is a socket port or an fs flag.
 */
const primitiveToNumber = (value: t.Node): number | undefined => {
  if (t.isStringLiteral(value)) return Number(value.value);
  if (t.isBooleanLiteral(value)) return Number(value.value);
  if (t.isNullLiteral(value)) return 0;
  if (t.isTemplateLiteral(value) && value.expressions.length === 0) {
    const cooked = value.quasis[0]?.value.cooked;
    return cooked === undefined || cooked === null ? undefined : Number(cooked);
  }
  return undefined;
};

/**
 * Whether an exactly readable expression is a non-finite number: an unshadowed
 * `NaN` or `Infinity`, or a unary operator applied to one. `void` is excluded
 * because it yields `undefined`, which both slots accept as the default.
 */
const isNonFiniteNumber = (
  value: t.Node,
  context: DataEffectTraversalContext,
): boolean => {
  const unshadowed = (node: t.Node): boolean =>
    t.isIdentifier(node) &&
    (node.name === "NaN" || node.name === "Infinity") &&
    isUnmodifiedGlobalReference(node, context.state, node.name);
  if (unshadowed(value)) return true;
  return (
    t.isUnaryExpression(value) &&
    value.operator !== "void" &&
    unshadowed(unwrapJavaScriptExpression(value.argument).node)
  );
};

/** `fs.open`, `fs.openSync` and `fs/promises.open` take the mode in slot 2. */
const rejectsOpenModeLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  context: DataEffectTraversalContext,
  callbackForm: boolean,
): boolean => {
  // A spread before the mode slot shifts the runtime position.
  if (
    t.isSpreadElement(node.arguments[0]) ||
    t.isSpreadElement(node.arguments[1])
  )
    return false;
  const mode = node.arguments[2];
  if (mode === undefined || t.isSpreadElement(mode)) return false;
  const value = unwrapJavaScriptExpression(mode).node;
  // Only callback-form fs.open treats a function in this slot as its callback.
  if (callbackForm && isFunctionValuedSyntax(value)) return false;
  // `null`, `undefined` and `void <expr>` all default the mode.
  if (t.isNullLiteral(value)) return false;
  // A no-expression template literal is exactly readable, so it is the same
  // string Node would receive.
  const octal = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  if (octal !== undefined && octal !== null) {
    if (!/^[0-7]+$/u.test(octal)) return true;
    // Leading zeros pad the text without changing the value, so the bound reads the
    // significant digits. Eleven octal digits cover the whole uint32 range, so a
    // longer significant run cannot fit and an eleven-digit one is exact.
    const digits = octal.replace(/^0+/u, "");
    return digits.length > 11 || Number.parseInt(digits, 8) > 4_294_967_295;
  }
  // A numeric mode is validated as an unsigned 32-bit integer.
  const bits = staticFlagBits(value, context);
  if (bits !== undefined) {
    if (bits === null) return false;
    // Values in `[2^31, 2^32-1]` abort the process rather than throwing, so
    // they stay undecided instead of being claimed as a synchronous throw.
    return !Number.isInteger(bits) || bits < 0 || bits > 4_294_967_295;
  }
  // `NaN` and `Infinity` are unshadowed globals, and neither is a mode; a unary
  // operator over one is the same non-finite number.
  if (isNonFiniteNumber(value, context)) return true;
  // BigInt, boolean, object and array literals all fail Node's mode check. A
  // unary operator over a BigInt literal is a BigInt too, and the range helpers
  // above only price numeric operands.
  return rejectsFlagOrModeLiteral(value);
};

/** `fs.open`, `fs.openSync` and `fs/promises.open` take the flag in slot 1. */
const openFlagInFirstArgument = (reference: AcquisitionReference): boolean =>
  reference.method === "open" || reference.method === "openSync"
    ? reference.specifier === "fs" || reference.specifier === "fs/promises"
    : false;

/** Node normalizes fs.open's callback before validating its function type. */
const rejectsOpenCallbackLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
): boolean => {
  // A spread can change both arity and which operand is the callback.
  if (node.arguments.some((argument) => t.isSpreadElement(argument)))
    return false;
  if (node.arguments.length < 3)
    return rejectsSemanticEventListener(node.arguments[1]);
  // A function-valued mode is the callback; an unknown mode may be one too.
  // Both can supersede a missing or invalid fourth operand.
  if (!rejectsSemanticEventListener(node.arguments[2])) return false;
  return rejectsSemanticEventListener(node.arguments[3]);
};

const collectAcquisitions = (
  program: t.Program,
  context: DataEffectTraversalContext,
): ResourceCandidate[] => {
  const output: ResourceCandidate[] = [];
  traverseDataEffects(program, context, (node) => {
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return;
    const reference = acquisitionMethod(node.callee, context.state);
    if (reference === null) return;
    if (
      openFlagInFirstArgument(reference) &&
      reference.builtinAuthority !== "candidate"
    ) {
      if (rejectsOpenPath(node, context.state)) return;
      const callbackForm =
        reference.specifier === "fs" && reference.method === "open";
      if (callbackForm && rejectsOpenCallbackLiteral(node)) return;
      if (rejectsOpenFlagLiteral(node, context, callbackForm)) return;
      if (rejectsOpenModeLiteral(node, context, callbackForm)) return;
    }
    output.push({
      node,
      specifier: reference.specifier,
      method: reference.method,
      ...(reference.builtinAuthority === undefined
        ? {}
        : { builtinAuthority: reference.builtinAuthority }),
      ownerCallableId: context.callableStack.at(-1) ?? null,
      resultBindingId: outerDataEffectBinding(node, context),
      resultIsPromise:
        reference.builtinAuthority === undefined &&
        reference.specifier === "fs/promises" &&
        reference.method === "open" &&
        !context.ancestors.some(
          (parent) =>
            t.isAwaitExpression(parent) &&
            unwrapJavaScriptExpression(parent.argument).node === node,
        ),
    });
  });
  return output;
};

/** FileHandle.close can run close listeners. Exempt receiver effects only
 * when the binding has no writes or exposures besides direct native closes. */
const hasOnlyDirectCloseInvocations = (
  binding: JavaScriptSemanticBindingState,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  bindingEffectsConfinedToReceiverCalls(binding, (node) => {
    if (!t.isCallExpression(node) || node.arguments.length !== 0) return false;
    const member = dataEffectMemberCallee(node);
    return (
      member !== null &&
      t.isIdentifier(member.object) &&
      semanticStaticPropertyName(member.property, member.computed) ===
        "close" &&
      resolveSemanticBindingState(state, member.object, member.object.name) ===
        binding
    );
  });

const collectReleases = (
  program: t.Program,
  context: DataEffectTraversalContext,
  acquisitions: readonly ResourceCandidate[],
): JavaScriptSemanticResourceOperation[] => {
  const byBinding = new Map<string, ResourceCandidate[]>();
  for (const acquisition of acquisitions) {
    if (acquisition.resultBindingId === null) continue;
    const existing = byBinding.get(acquisition.resultBindingId) ?? [];
    existing.push(acquisition);
    byBinding.set(acquisition.resultBindingId, existing);
  }
  const output: JavaScriptSemanticResourceOperation[] = [];
  const isolatedFileHandles = new Map<string, boolean>();
  traverseDataEffects(program, context, (node) => {
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return;
    const member = dataEffectMemberCallee(node);
    if (member === null || !t.isIdentifier(member.object)) return;
    const method = RELEASE_METHODS.find(
      (candidate) =>
        candidate ===
        semanticStaticPropertyName(member.property, member.computed),
    );
    if (method === undefined) return;
    const binding = resolveSemanticBindingState(
      context.state,
      member.object,
      member.object.name,
    );
    const candidates =
      binding === undefined ? [] : (byBinding.get(binding.bindingId) ?? []);
    if (binding === undefined || candidates.length === 0) return;
    const opaqueReceiver = opaqueCodeMayRebindBinding(
      binding,
      context.state,
      member.object,
    );
    const receiver = semanticBindingAtRead(
      binding,
      member.object,
      context.state,
    );
    const knownAcquisitions = new Set<t.Node>(
      candidates
        .filter(({ builtinAuthority }) => builtinAuthority === undefined)
        .map(({ node }) => node),
    );
    const selectedSources = [
      ...receiver.binding.initializers,
      ...receiver.binding.referenceInitializers,
    ];
    const fresh =
      receiver.status === "ordered" &&
      receiver.hasDefiniteInitializer &&
      selectedSources.length > 0 &&
      selectedSources.every(
        ({ node, projection }) =>
          projection.length === 0 &&
          knownAcquisitions.has(resourceInitializer(node).value),
      );
    const releasesFor = (acquisition: ResourceCandidate) =>
      builtinResourceReleases(acquisition.specifier, acquisition.method);
    const linked = candidates.filter(
      (acquisition) =>
        releasesFor(acquisition)?.[method] !== undefined &&
        (!acquisition.resultIsPromise ||
          opaqueReceiver ||
          mayReceiveFulfilledHandle(
            receiver.binding,
            acquisition,
            knownAcquisitions,
            context.state,
          )),
    );
    // No linked acquisition exposes this release method, so the call is not a
    // release of it at all: Node throws at the call site instead.
    if (linked.length === 0) return;
    const possibleAcquisitions = new Set(linked.map(({ node }) => node));
    const [first] = linked;
    const members =
      linked.length === 1 && first ? releasesFor(first) : undefined;
    const release = members?.[method];
    const streamConstructor =
      first?.specifier !== "fs"
        ? undefined
        : first.method === "createReadStream"
          ? "ReadStream"
          : first.method === "createWriteStream"
            ? "WriteStream"
            : undefined;
    const streamConstructorMayHaveChanged =
      first !== undefined &&
      streamConstructor !== undefined &&
      requiredModuleChanged(
        "fs",
        [streamConstructor],
        first.node,
        context.state,
      );
    let isolatedNativeCloses = false;
    if (
      fresh &&
      first?.specifier === "fs/promises" &&
      release?.owner === "instance"
    ) {
      isolatedNativeCloses =
        isolatedFileHandles.get(binding.bindingId) ??
        hasOnlyDirectCloseInvocations(binding, context.state);
      isolatedFileHandles.set(binding.bindingId, isolatedNativeCloses);
      isolatedNativeCloses =
        isolatedNativeCloses &&
        !requiredModuleChanged(
          "events",
          ["prototype", "emit"],
          member,
          context.state,
        );
    }
    output.push({
      resourceId: `resource:release:${String(node.start ?? -1)}:${String(node.end ?? -1)}`,
      kind: "release",
      method,
      location: range(node),
      ownerCallableId: context.callableStack.at(-1) ?? null,
      resultBindingId: binding.bindingId,
      linkedResourceIds: linked.map(resourceCandidateId).sort(),
      ...(linked.some((value) => value.builtinAuthority === "candidate")
        ? { builtinAuthority: "candidate" as const }
        : {}),
      resolution: knownCoverage(
        !opaqueReceiver &&
          !streamConstructorMayHaveChanged &&
          release !== undefined &&
          !releaseMethodMayHaveChanged(
            binding,
            method,
            member,
            context.state,
            possibleAcquisitions,
            { fresh, release, isolatedNativeCloses },
          ) &&
          !release.delegates?.some((dependency) =>
            releaseMethodMayHaveChanged(
              binding,
              dependency,
              node,
              context.state,
              possibleAcquisitions,
              { fresh, release: members?.[dependency] },
            ),
          ) &&
          (binding.kind !== "parameter" || receiver.hasDefiniteInitializer) &&
          linked.length === 1 &&
          linked[0]?.constructorUncertain !== true &&
          holdsOnlyAcquisitions(binding, linked, context.state),
        "resource release resolution partial",
      ),
    });
  });
  return output;
};

/** Receiver identity alone cannot prove a release method survived mutation. */
const releaseMethodMayHaveChanged = (
  binding: JavaScriptSemanticBindingState,
  method: string,
  read: t.Node,
  state: JavaScriptSemanticAnalysisState,
  acquisitions: ReadonlySet<t.Node>,
  {
    fresh,
    release,
    isolatedNativeCloses = false,
  }: {
    fresh: boolean;
    release: BuiltinResourceReleaseMember | undefined;
    isolatedNativeCloses?: boolean;
  },
): boolean => {
  const targetsAcquisition = (
    effect: JavaScriptSemanticMemberEffect,
  ): boolean => {
    const capture = effect.receiverAt ?? effect.node;
    if (capture === undefined) return true;
    const selected = semanticBindingAtRead(binding, capture, state);
    if (selected.status !== "ordered") return true;
    // Empty incoming values cannot be the fresh acquisition selected later.
    // Keep ambiguous aliases and projections unless the owner excludes them.
    return [
      ...selected.binding.initializers,
      ...selected.binding.referenceInitializers,
    ].some(
      ({ node, projection }) =>
        projection.length > 0 ||
        !binding.initializers.some((source) => source.node === node) ||
        acquisitions.has(resourceInitializer(node).value),
    );
  };
  return bindingMethodMayHaveChanged(binding, method, read, state, {
    fresh,
    inherited: release?.owner !== "instance",
    definingPrototypeDepth: fresh ? release?.definingPrototypeDepth : undefined,
    isolatedNativeCloses,
    targets: targetsAcquisition,
  });
};

/** Unwrap only direct awaits; a standalone await does not write its operand. */
const resourceInitializer = (node: t.Node) => {
  let value = unwrapJavaScriptExpression(node).node;
  let awaited = false;
  while (t.isAwaitExpression(value)) {
    awaited = true;
    value = unwrapJavaScriptExpression(value.argument).node;
  }
  return { value, awaited };
};

/** Unknown receiver writes retain a candidate; known other acquisitions do not alias it. */
const mayReceiveFulfilledHandle = (
  binding: JavaScriptSemanticBindingState,
  acquisition: ResourceCandidate,
  knownAcquisitions: ReadonlySet<t.Node>,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  [...binding.initializers, ...binding.referenceInitializers].some(
    ({ node, projection }) => {
      if (projection.length > 0) return true;
      const { value, awaited } = resourceInitializer(node);
      if (value === acquisition.node) return awaited;
      if (isNullishPlaceholder(value, state)) return false;
      return !knownAcquisitions.has(value);
    },
  );

/**
 * A lexical handle identifies its acquisition only while every value written
 * to the binding is that acquisition itself. Any replacement, even a
 * conditional or later one, leaves the released resource a candidate. A
 * nullish placeholder, as in `let h = null; try { h = open() } finally {
 * h?.close() }`, releases nothing else: the call is skipped or throws.
 */
const holdsOnlyAcquisitions = (
  binding: JavaScriptSemanticBindingState,
  linked: readonly ResourceCandidate[],
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  [...binding.initializers, ...binding.referenceInitializers].every(
    ({ node, projection }) => {
      if (projection.length > 0) return false;
      const { value } = resourceInitializer(node);
      return (
        isNullishPlaceholder(value, state) ||
        linked.some((acquisition) => acquisition.node === value)
      );
    },
  );

const isUndefinedPlaceholder = (
  value: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  t.isUnaryExpression(value, { operator: "void" }) ||
  isUnmodifiedGlobalReference(value, state, "undefined");

const isNullishPlaceholder = (
  value: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean => t.isNullLiteral(value) || isUndefinedPlaceholder(value, state);

/**
 * Whether a member value is absent, which Node reads as "this option was not passed".
 *
 * `null` and `void …` are absent by syntax. The bare `undefined` name is absent only
 * while nothing has rebound it: under `const undefined = false` the member carries
 * `false`, so the option is present.
 */
const isAbsentOptionValue = (
  value: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  isNullishJavaScriptSyntax(value) ||
  (t.isIdentifier(value) &&
    value.name === "undefined" &&
    isUnmodifiedGlobalReference(value, state, "undefined"));

const immutableAcquisition = (
  candidate: ResourceCandidate,
): JavaScriptSemanticResourceOperation => ({
  resourceId: resourceCandidateId(candidate),
  kind: "acquire",
  method: candidate.method,
  ...(candidate.builtinAuthority === undefined
    ? {}
    : { builtinAuthority: candidate.builtinAuthority }),
  location: range(candidate.node),
  ownerCallableId: candidate.ownerCallableId,
  resultBindingId: candidate.resultBindingId,
  linkedResourceIds: [],
  resolution: knownCoverage(
    candidate.constructorUncertain !== true,
    "the constructor that produced this acquisition is not certain",
  ),
});

interface AcquisitionReference {
  readonly builtinAuthority?: "candidate";
  readonly specifier: string;
  readonly method: JavaScriptSemanticResourceOperation["method"];
}

const acquisitionMethod = (
  callee: t.Node,
  state: JavaScriptSemanticAnalysisState,
): AcquisitionReference | null => {
  for (const specifier of BUILTIN_RESOURCE_SPECIFIERS) {
    const identity = builtinDataEffectIdentity(callee, state, [specifier]);
    const method =
      identity?.path.length === 1 ? (identity.path[0] ?? null) : null;
    if (
      method !== null &&
      (
        BUILTIN_RESOURCE_METHODS[
          specifier as keyof typeof BUILTIN_RESOURCE_METHODS
        ] as readonly string[]
      ).includes(method)
    )
      return {
        specifier,
        ...(identity?.builtinAuthority === undefined
          ? {}
          : { builtinAuthority: identity.builtinAuthority }),
        method: method as JavaScriptSemanticResourceOperation["method"],
      };
  }
  return null;
};
const resourceCandidateId = (candidate: ResourceCandidate): string =>
  `resource:acquire:${String(candidate.node.start ?? -1)}:${String(candidate.node.end ?? -1)}`;

const isValidSocketPortNumber = (port: number): boolean =>
  Number.isInteger(port) && port >= 0 && port <= 65535;

const isValidSocketPortString = (port: string): boolean =>
  port.trim().length > 0 && isValidSocketPortNumber(Number(port));

const isUnshadowedNonFiniteIdentifier = (
  value: t.Node,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  t.isIdentifier(value) &&
  (value.name === "NaN" || value.name === "Infinity") &&
  isUnmodifiedGlobalReference(value, state, value.name);

/**
 * `net` and `tls` validate a numeric port before creating a socket, so a
 * literal port outside `[0, 65535]`, a fractional, non-finite, BigInt, boolean
 * or `null` first argument throws synchronously and no socket exists. A string
 * is a Unix socket path and an object may carry a path, so only an exactly
 * readable non-port literal is decided. `""` is a path with no length, which
 * Node also rejects.
 *
 * `net` also rejects an omitted or undefined port, before it returns a socket.
 * TLS merges later options, so a later `port`, `path`, `socket`, or dynamic
 * object argument can override the first slot.
 */
const rejectsSocketLiteralArguments = (
  node: t.CallExpression | t.OptionalCallExpression,
  specifier: string,
  context: DataEffectTraversalContext,
): boolean => {
  if (specifier === "tls" && node.arguments.length > 1) {
    const effective = socketOptionReader(node, specifier, context.state);
    if (
      effective === undefined ||
      socketIgnoresTcpOptions(effective, specifier, context.state, node) ||
      effective("port") !== undefined
    )
      return false;
  }
  const port = node.arguments[0];
  if (port === undefined) return specifier === "net";
  if (t.isSpreadElement(port)) return false;
  const value = unwrapJavaScriptExpression(port).node;
  if (
    specifier === "net" &&
    (t.isUnaryExpression(value, { operator: "void" }) ||
      isUnmodifiedGlobalReference(value, context.state, "undefined"))
  )
    return true;
  if (t.isStringLiteral(value)) return value.value.length === 0;
  if (
    t.isNullLiteral(value) ||
    t.isBigIntLiteral(value) ||
    t.isBooleanLiteral(value)
  )
    return true;
  if (t.isNumericLiteral(value)) return !isValidSocketPortNumber(value.value);
  // `NaN` and `Infinity` are unshadowed globals, and neither is a port.
  if (isUnshadowedNonFiniteIdentifier(value, context.state)) return true;
  // Numeric unary operators are judged by their result: `-0` is port zero,
  // and `~(-1.5)` is zero too. `typeof` instead yields a nonempty IPC path.
  if (t.isUnaryExpression(value)) {
    if (value.operator === "!" || value.operator === "delete") return true;
    const number = unaryOperandNumber(value, context, 0);
    return number !== undefined && !isValidSocketPortNumber(number);
  }
  return false;
};

/**
 * The TLS protocol version names Node accepts for `minVersion` and `maxVersion`.
 *
 * Measured on Node 24.22.1: `"TLSv1"`, `"TLSv1.1"`, `"TLSv1.2"` and `"TLSv1.3"` connect
 * while `"TLSv1.0"`, `"tlsv1"`, `"tlsv1.2"`, `"TLSv1.4"`, `"nope"` and `""` throw
 * `ERR_TLS_INVALID_PROTOCOL_VERSION`. The set is exact and case-sensitive, so it is a
 * closed list rather than a pattern.
 */
const TLS_PROTOCOL_VERSIONS = new Set([
  "TLSv1",
  "TLSv1.1",
  "TLSv1.2",
  "TLSv1.3",
]);

/** Select Node's merge target and source without conflating typeof with own keys. */
const tlsOptionMerge = (
  node: t.CallExpression | t.OptionalCallExpression,
  state: JavaScriptSemanticAnalysisState,
):
  | {
      readonly target: t.ObjectExpression | "fresh" | "unknown";
      readonly source: t.Node | undefined;
    }
  | undefined => {
  if (node.arguments.some((argument) => t.isSpreadElement(argument)))
    return undefined;
  const argument = (index: number): t.Node | undefined => {
    const value = node.arguments[index];
    return value === undefined
      ? undefined
      : unwrapJavaScriptExpression(value as t.Node).node;
  };
  const objectKind = (
    value: t.Node | undefined,
  ): "object" | "non-object" | "unknown" => {
    if (value === undefined) return "non-object";
    if (
      t.isObjectExpression(value) ||
      t.isArrayExpression(value) ||
      t.isRegExpLiteral(value) ||
      t.isNewExpression(value)
    )
      return "object";
    if (
      isFunctionValuedSyntax(value) ||
      primitiveOwnKeys(value, (child) => isNullishPlaceholder(child, state)) !==
        null
    )
      return "non-object";
    return "unknown";
  };
  const first = argument(0);
  const firstKind = objectKind(first);
  const second = argument(1);
  const secondKind = objectKind(second);
  if (firstKind === "unknown" || secondKind === "unknown") return undefined;
  return {
    target:
      firstKind === "non-object"
        ? "fresh"
        : t.isObjectExpression(first)
          ? first
          : "unknown",
    source: secondKind === "object" ? second : argument(2),
  };
};

/**
 * The value Node reads for one `net`/`tls` option member: a node, `undefined` when
 * the member is absent, or `"unknown"` when an accessor, a prototype write or a
 * dynamic copy could change it. `tls` merges its option arguments (see
 * `tlsOptionMerge`); `net` reads only an options object in argument 0. Returns
 * `undefined` when the options themselves are not statically known.
 *
 * The answer stays unknown whenever an accessor could have written the member
 * first. Measured on Node 24.22.1,
 * `{get side() { this.minVersion = "TLSv1.2"; }, minVersion: "nope"}` connects because
 * the getter runs during Node's own copy, and a `set minVersion` in an earlier argument
 * absorbs a later write. Both are bodies this reader does not run.
 */
const socketOptionReader = (
  node: t.CallExpression | t.OptionalCallExpression,
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
): ((member: string) => t.Node | "unknown" | undefined) | undefined => {
  let target: t.ObjectExpression | undefined;
  let source: t.Node | undefined;
  if (specifier === "tls") {
    const merge = tlsOptionMerge(node, state);
    if (merge === undefined || merge.target === "unknown") return undefined;
    target = merge.target === "fresh" ? undefined : merge.target;
    source = merge.source;
  } else if (specifier === "net") {
    const first = node.arguments[0];
    if (
      first === undefined ||
      node.arguments.some((argument) => t.isSpreadElement(argument))
    )
      return undefined;
    const options = unwrapJavaScriptExpression(first as t.Node).node;
    if (!t.isObjectExpression(options)) return undefined;
    target = options;
  } else return undefined;
  const isNullish = (value: t.Node) => isNullishPlaceholder(value, state);
  // A known source value proves the final option only when target writes are
  // ordinary. Target prototypes and copied __proto__ can absorb later writes.
  const targetPrototype = target?.properties.find(
    (property): property is t.ObjectProperty =>
      t.isObjectProperty(property) && isObjectPrototypeSetter(property),
  );
  if (
    targetPrototype !== undefined &&
    primitiveOwnKeys(targetPrototype.value, isNullish) === null
  )
    return undefined;
  const sourceReader = staticObjectCopyPropertyReader(source, isNullish);
  const copiedPrototype = sourceReader("__proto__");
  if (
    copiedPrototype.status === "dynamic" ||
    (copiedPrototype.status === "explicit" &&
      primitiveOwnKeys(copiedPrototype.value, isNullish) === null)
  )
    return undefined;
  const objects = [target, source].filter(
    (value): value is t.ObjectExpression => t.isObjectExpression(value),
  );
  const accessorWritten = objects.some((options) =>
    options.properties.some(
      (property) => t.isObjectMethod(property) && property.kind !== "method",
    ),
  );
  const targetReader = staticObjectPropertyReader(target, isNullish);
  const readers = [targetReader, sourceReader];
  const inheritedSetterMayPrecede =
    specifier === "tls" &&
    (targetPrototype === undefined ||
      !t.isNullLiteral(
        unwrapJavaScriptExpression(targetPrototype.value).node,
      )) &&
    prototypeMutationMayPrecede(state, "Object", node);
  return (member) => {
    // TLS assigns into the target. An inherited setter can absorb both a
    // positional default and a copied source value before an own slot exists.
    if (inheritedSetterMayPrecede && targetReader(member).status !== "explicit")
      return "unknown";
    let read: t.Node | "unknown" | undefined;
    for (const reader of readers) {
      const property = reader(member);
      if (property.status === "missing") continue;
      read =
        property.status !== "explicit" || accessorWritten
          ? "unknown"
          : property.value;
    }
    return read;
  };
};

/**
 * Whether a `tls` call carries a protocol version Node rejects.
 *
 * `tls.connect` resolves the version before it opens a socket, so a bad literal throws
 * from the call itself and no socket exists. Measured on Node 24.22.1: `null` and
 * `undefined` are accepted as "not given", every other non-string value throws
 * `ERR_TLS_INVALID_PROTOCOL_VERSION` (a BigInt throws `TypeError`), and a string is
 * accepted only when it is one of `TLS_PROTOCOL_VERSIONS`.
 *
 * A truthy `secureContext` bypasses version parsing — Node uses
 * `options.secureContext || tls.createSecureContext(options)` — while a falsy one does
 * not, so only a truthy context ends the check. An unknown member keeps the
 * acquisition (see `socketOptionReader`).
 *
 * Only `tls` reads these members, so `net` is not consulted.
 */
const rejectsTlsProtocolVersionLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (specifier !== "tls") return false;
  const effective = socketOptionReader(node, specifier, state);
  if (effective === undefined) return false;
  // A truthy context means Node never parses the members at all. The shared owner
  // already treats `-0` as falsy. Measured on Node 24.22.1,
  // `{secureContext: -0, minVersion: "nope"}` throws while a real context connects.
  const context = effective("secureContext");
  if (context === "unknown") return false;
  if (
    context !== undefined &&
    !isNullishPlaceholder(context, state) &&
    staticJavaScriptTruthiness(context) !== false
  )
    return false;
  const rejectsValue = (value: t.Node): boolean => {
    const read = unwrapJavaScriptExpression(value).node;
    // `null` and `undefined` mean "not given", which Node accepts.
    if (isNullishPlaceholder(read, state)) return false;
    if (t.isStringLiteral(read)) return !TLS_PROTOCOL_VERSIONS.has(read.value);
    if (t.isTemplateLiteral(read) && read.expressions.length === 0) {
      const cooked = read.quasis[0]?.value.cooked;
      if (cooked === null || cooked === undefined) return false;
      return !TLS_PROTOCOL_VERSIONS.has(cooked);
    }
    // Numeric, boolean and typeof results cannot equal an admitted version
    // string. `void` is the accepted undefined/default case.
    if (t.isUnaryExpression(read)) return read.operator !== "void";
    // `NaN` and `Infinity` are unshadowed globals and neither is a version name, the
    // same way the adjacent port filter treats them.
    if (isUnshadowedNonFiniteIdentifier(read, state)) return true;
    if (readExactJavaScriptLiteral(read).found) return true;
    // Every other statically known shape is truthy and not a string, so the call throws.
    if (
      t.isObjectMethod(read) ||
      t.isNumericLiteral(read) ||
      t.isBooleanLiteral(read) ||
      t.isBigIntLiteral(read) ||
      t.isObjectExpression(read) ||
      t.isArrayExpression(read) ||
      t.isRegExpLiteral(read) ||
      t.isArrowFunctionExpression(read) ||
      t.isFunctionExpression(read) ||
      t.isClassExpression(read) ||
      t.isNewExpression(read)
    )
      return true;
    return false;
  };
  for (const member of ["minVersion", "maxVersion"] as const) {
    const read = effective(member);
    if (read === undefined || read === "unknown") continue;
    if (rejectsValue(read)) return true;
  }
  return rejectsSecureProtocolLiteral(effective, state);
};

/**
 * The `secureProtocol` method names Node accepts. Measured on Node 24.22.1, these
 * connect while `"SSLv2_method"`, `"SSLv3_method"` and their client/server forms,
 * `"TLSv1_3_method"`, `"DTLS_method"`, `"tls_method"`, `"TLS_METHOD"`, `"bogus"`
 * and `""` throw `ERR_TLS_INVALID_PROTOCOL_METHOD`. The set is exact and
 * case-sensitive.
 */
const TLS_SECURE_PROTOCOLS = new Set(
  ["TLS", "TLSv1", "TLSv1_1", "TLSv1_2", "SSLv23"].flatMap((family) => [
    `${family}_method`,
    `${family}_client_method`,
    `${family}_server_method`,
  ]),
);

/**
 * Whether `secureProtocol` makes `tls.connect` throw before a socket exists.
 *
 * Measured on Node 24.22.1, after the same truthy-`secureContext` bypass as the
 * version members:
 *
 *   a string outside TLS_SECURE_PROTOCOLS, including ""  -> THREW ERR_TLS_INVALID_PROTOCOL_METHOD
 *   a non-string value such as 5, true or {}             -> socket (Node ignores it)
 *   a truthy value beside a minVersion or maxVersion that
 *   is not null or undefined, even "TLS_method"          -> THREW ERR_TLS_PROTOCOL_VERSION_CONFLICT
 *   "TLS_method" beside a null or undefined version      -> socket
 *   0 beside a minVersion                                -> socket
 */
const rejectsSecureProtocolLiteral = (
  effective: (member: string) => t.Node | "unknown" | undefined,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const protocol = effective("secureProtocol");
  if (protocol === undefined || protocol === "unknown") return false;
  const read = unwrapJavaScriptExpression(protocol).node;
  if (isNullishPlaceholder(read, state)) return false;
  const literal = readExactJavaScriptLiteral(read);
  if (
    literal.found &&
    typeof literal.value === "string" &&
    !TLS_SECURE_PROTOCOLS.has(literal.value)
  )
    return true;
  // A literal read exactly, including a no-substitution template, decides its own
  // truthiness; the shared truthiness reader does not price templates.
  const truthy = literal.found
    ? Boolean(literal.value)
    : staticJavaScriptTruthiness(read);
  if (truthy !== true) return false;
  return (["minVersion", "maxVersion"] as const).some((member) => {
    const version = effective(member);
    if (version === undefined || version === "unknown") return false;
    const value = unwrapJavaScriptExpression(version).node;
    return (
      !isNullishPlaceholder(value, state) &&
      (readExactJavaScriptLiteral(value).found ||
        t.isTemplateLiteral(value) ||
        t.isObjectExpression(value) ||
        t.isArrayExpression(value))
    );
  });
};

/**
 * Whether `tls.connect` slot 0 supplies a pipe name (`path`) before later option
 * objects are merged. Measured on Node 24/26: `normalizeConnectArgs` treats any
 * string where `Number(s) >= 0` is false (such as `"/tmp/s"` or `"-1"`) as `path`.
 */
const tlsPositionalSuppliesPipePath = (
  node: t.CallExpression | t.OptionalCallExpression,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const firstArg = node.arguments[0];
  if (firstArg === undefined || t.isSpreadElement(firstArg)) return false;
  const first = unwrapJavaScriptExpression(firstArg).node;
  if (
    t.isObjectExpression(first) ||
    t.isArrayExpression(first) ||
    t.isRegExpLiteral(first) ||
    t.isNewExpression(first) ||
    isFunctionValuedSyntax(first) ||
    primitiveOwnKeys(first, (child) => isNullishPlaceholder(child, state)) ===
      "none" ||
    isUnshadowedNonFiniteIdentifier(first, state)
  )
    return false;
  if (t.isStringLiteral(first)) return !(Number(first.value) >= 0);
  if (t.isTemplateLiteral(first) && first.expressions.length === 0) {
    const cooked = first.quasis[0]?.value.cooked;
    return typeof cooked === "string" ? !(Number(cooked) >= 0) : true;
  }
  if (t.isUnaryExpression(first)) {
    // Only `typeof` yields a string whose `Number(...)` is NaN (a pipe path).
    return first.operator === "typeof";
  }
  return true;
};

/**
 * Whether a `path` or TLS `socket` takes precedence over `host` and `port`,
 * including via an inherited `Object.prototype` property when absent.
 */
const socketIgnoresTcpOptions = (
  effective: (member: string) => t.Node | "unknown" | undefined,
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
  node: t.CallExpression | t.OptionalCallExpression,
): boolean => {
  const falsy = (value: t.Node) =>
    isNullishPlaceholder(value, state) ||
    staticJavaScriptTruthiness(value) === false;
  // Node reads an absent member through the prototype chain, so a write to
  // Object.prototype that may run first can supply a path or socket.
  const inheritable = prototypeMutationMayPrecede(state, "Object", node);
  for (const member of specifier === "tls" ? ["path", "socket"] : ["path"]) {
    const value = effective(member);
    if (value === "unknown" || (value !== undefined && !falsy(value)))
      return true;
    if (
      member === "path" &&
      value === undefined &&
      specifier === "tls" &&
      tlsPositionalSuppliesPipePath(node, state)
    )
      return true;
    if (value === undefined && inheritable) return true;
  }
  return false;
};

/**
 * Whether a `net`/`tls` call carries a `host` option Node rejects.
 *
 * Measured on Node 24.22.1: both connect through `options.host || "localhost"` and
 * throw `ERR_INVALID_ARG_TYPE` from the call when that is not a string, so a truthy
 * non-string host leaves no socket while a falsy one (`0`, `""`, `false`, `null`)
 * connects to localhost. A truthy `path` connects a pipe and a truthy TLS `socket`
 * skips the connect, so neither reads `host`, and an absent one may be inherited
 * from a patched `Object.prototype`. Anything not statically known keeps the
 * acquisition.
 */
const rejectsSocketHostMember = (
  node: t.CallExpression | t.OptionalCallExpression,
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  const effective = socketOptionReader(node, specifier, state);
  if (effective === undefined) return false;
  if (socketIgnoresTcpOptions(effective, specifier, state, node)) return false;
  const host = effective("host");
  if (host === undefined || host === "unknown") return false;
  // Every statically truthy shape other than a string literal is a non-string.
  return (
    staticJavaScriptTruthiness(host) === true &&
    !t.isStringLiteral(unwrapJavaScriptExpression(host).node)
  );
};

const rejectsSocketPortOptionValue = (
  rawPort: t.Node,
  context: DataEffectTraversalContext,
): boolean => {
  const value = unwrapJavaScriptExpression(rawPort).node;
  // Explicit `null` throws ERR_INVALID_ARG_TYPE even when `options.path` is passed;
  // `undefined` / `void` is checked alongside `options.path` in `rejectsSocketPortMember`.
  if (t.isNullLiteral(value)) return true;
  if (isUndefinedPlaceholder(value, context.state)) return false;
  if (t.isStringLiteral(value)) return !isValidSocketPortString(value.value);
  if (t.isTemplateLiteral(value)) {
    if (value.expressions.length > 0) return false;
    const cooked = value.quasis[0]?.value.cooked;
    return typeof cooked === "string" && !isValidSocketPortString(cooked);
  }
  if (t.isNumericLiteral(value)) return !isValidSocketPortNumber(value.value);
  if (isUnshadowedNonFiniteIdentifier(value, context.state)) return true;
  if (t.isUnaryExpression(value)) {
    if (
      value.operator === "!" ||
      value.operator === "delete" ||
      value.operator === "typeof"
    )
      return true;
    const argument = unwrapJavaScriptExpression(value.argument).node;
    if (
      t.isBigIntLiteral(argument) ||
      isUnmodifiedGlobalReference(argument, context.state, "undefined")
    )
      return true;
    const number = unaryOperandNumber(value, context, 0);
    return number !== undefined && !isValidSocketPortNumber(number);
  }
  return (
    t.isBooleanLiteral(value) ||
    t.isBigIntLiteral(value) ||
    t.isRegExpLiteral(value) ||
    t.isObjectExpression(value) ||
    t.isArrayExpression(value) ||
    t.isObjectMethod(value) ||
    t.isArrowFunctionExpression(value) ||
    t.isFunctionExpression(value) ||
    t.isClassExpression(value) ||
    t.isNewExpression(value)
  );
};

/**
 * Whether a `net`/`tls` call carries a statically known `options.port` Node rejects.
 * Uses `socketOptionReader` so TLS option merging, spread/accessor overrides, and
 * `path` / `socket` / `Object.prototype` precedence follow Node's `net`/`tls` rules.
 */
const rejectsSocketPortMember = (
  node: t.CallExpression | t.OptionalCallExpression,
  specifier: string,
  context: DataEffectTraversalContext,
): boolean => {
  const effective = socketOptionReader(node, specifier, context.state);
  if (effective === undefined) return false;
  if (socketIgnoresTcpOptions(effective, specifier, context.state, node))
    return false;
  const port = effective("port");
  if (port === undefined || port === "unknown") return false;
  if (
    isUndefinedPlaceholder(unwrapJavaScriptExpression(port).node, context.state)
  ) {
    const path = effective("path");
    if (path === "unknown") return false;
    // Absent or nullish `path` with `port: undefined` throws ERR_MISSING_ARGS;
    // any non-nullish `path` (including `""`, `0`, `false`) connects on port 0.
    return (
      path === undefined ||
      isNullishPlaceholder(unwrapJavaScriptExpression(path).node, context.state)
    );
  }
  return rejectsSocketPortOptionValue(port, context);
};

/** Only `net`/`tls` sockets take a port in argument 0. */
const socketPortInFirstArgument = (
  candidate: Pick<AcquisitionReference, "specifier">,
): boolean => candidate.specifier === "net" || candidate.specifier === "tls";
