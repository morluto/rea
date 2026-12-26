import { appendToMapList } from "../appendToMapList.js";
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
  createDataEffectTraversalContext,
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
  readonly resultIsPromise: boolean;
  readonly constructorUncertain?: true;
}

export const collectJavaScriptSemanticResources = (
  program: t.Program,
  state: JavaScriptSemanticAnalysisState,
  callables: readonly JavaScriptSemanticCallable[],
): JavaScriptSemanticResourceOperation[] => {
  const context = createDataEffectTraversalContext(state, callables);
  const { candidates, rejectedOpenCalls } = collectAcquisitions(
    program,
    context,
  );
  const acquisitions = candidates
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
        !builtinModuleSubtreeUnmodified(
          "stream",
          [
            candidate.method === "createReadStream" ? "Readable" : "Writable",
            "prototype",
          ],
          candidate.node,
          state,
        ) ||
        !builtinModuleSubtreeUnmodified(
          "stream",
          ["Stream", "prototype"],
          candidate.node,
          state,
        ) ||
        !builtinModuleSubtreeUnmodified(
          "stream",
          ["prototype"],
          candidate.node,
          state,
        ) ||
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
    ...collectReleases(program, context, acquisitions, rejectedOpenCalls),
  ];
};

const isFunctionValuedSyntax = (value: t.Node): boolean =>
  t.isFunctionExpression(value) ||
  t.isArrowFunctionExpression(value) ||
  t.isClassExpression(value);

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
  if (t.isUnaryExpression(value)) return value.operator !== "typeof";
  const text = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  return text?.includes("\0") ?? false;
};

const streamOptionsInSecondArgument = (
  candidate: Pick<AcquisitionReference, "specifier" | "method">,
): boolean =>
  candidate.specifier === "fs" &&
  (candidate.method === "createReadStream" ||
    candidate.method === "createWriteStream");

type StreamMemberValue =
  | { readonly kind: "absent" }
  | { readonly kind: "refused" }
  | { readonly kind: "number"; readonly value: number }
  | undefined;

const unaryBigIntOperand = (
  value: t.UnaryExpression,
): bigint | "throws" | undefined => {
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
    (t.isMetaProperty(value) && value.meta.name === "import")
  )
    return { kind: "refused" };
  return undefined;
};

const optionsHasEagerAccessor = (object: t.ObjectExpression): boolean =>
  object.properties.some(
    (property) => t.isObjectMethod(property) && property.kind === "get",
  );

const rejectsStreamOptionsLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  readStream: boolean,
  context: DataEffectTraversalContext,
): boolean => {
  if (t.isSpreadElement(node.arguments[0])) return false;
  const options = node.arguments[1];
  if (options === undefined || t.isSpreadElement(options)) return false;
  const value = unwrapJavaScriptExpression(options).node;
  if (!t.isObjectExpression(value)) return false;
  if (optionsHasEagerAccessor(value)) return false;
  if (prototypeMutationMayPrecede(context.state, "Object", node)) return false;
  if (staticObjectProperty(value, "__proto__").status !== "missing")
    return false;
  const member = (name: string): StreamMemberValue => {
    const read = staticObjectProperty(value, name);
    if (read.status !== "explicit") return undefined;
    const memberValue = unwrapJavaScriptExpression(read.value as t.Node).node;
    if (name === "fd" && t.isNewExpression(memberValue)) return undefined;
    if (name === "fd" && t.isMetaProperty(memberValue)) return undefined;
    if (
      name === "fd" &&
      t.isObjectExpression(memberValue) &&
      staticObjectProperty(memberValue, "__proto__").status !== "missing"
    )
      return undefined;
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
  if (rejectsIndex("start", Number.MAX_SAFE_INTEGER, false, false)) return true;
  if (readStream && rejectsIndex("end", Number.MAX_SAFE_INTEGER, false, true))
    return true;
  if (rejectsIndex("fd", 2_147_483_647, true, false)) return true;
  if (rejectsIndex("highWaterMark", Number.POSITIVE_INFINITY, true, false))
    return true;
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

const encodingTruthiness = (
  value: t.Node,
  context: DataEffectTraversalContext,
): boolean | undefined => {
  const shared = staticJavaScriptTruthiness(value);
  if (shared !== undefined) return shared;
  if (
    t.isObjectMethod(value) ||
    t.isClassExpression(value) ||
    t.isRegExpLiteral(value) ||
    t.isNewExpression(value) ||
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
  if (value.operator === "typeof") return true;
  if (value.operator === "delete") return undefined;
  if (value.operator === "void") return false;
  if (value.operator === "!") {
    const operand = encodingTruthiness(
      unwrapJavaScriptExpression(value.argument).node,
      context,
    );
    return operand === undefined ? undefined : !operand;
  }
  const bigint = unaryBigIntOperand(value);
  if (bigint === "throws") return true;
  if (bigint !== undefined) return bigint !== 0n;
  const number = unaryOperandNumber(value, context, 0);
  if (number === undefined) return undefined;
  return number !== 0 && !Number.isNaN(number);
};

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
    return readStream
      ? validatorUnmodified || decoderUnmodified
      : validatorUnmodified;
  }
  if (!validatorUnmodified) return false;
  const truthiness = encodingTruthiness(value, context);
  if (truthiness === undefined) return false;
  if (!truthiness) return false;
  return !t.isStringLiteral(value) && !t.isTemplateLiteral(value);
};

const rejectsOpenFlagLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  context: DataEffectTraversalContext,
  callbackForm: boolean,
): boolean => {
  if (t.isSpreadElement(node.arguments[0])) return false;
  const flag = node.arguments[1];
  if (flag === undefined || t.isSpreadElement(flag)) return false;
  const value = unwrapJavaScriptExpression(flag).node;
  if (
    callbackForm &&
    isFunctionValuedSyntax(value) &&
    node.arguments.every(
      (argument, index) => index < 2 || t.isSpreadElement(argument),
    )
  )
    return false;
  const flagText = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  if (flagText !== undefined && flagText !== null)
    return !FS_OPEN_FLAGS.has(flagText);
  const bits = staticFlagBits(value, context);
  if (bits !== undefined)
    return (
      bits !== null &&
      (!Number.isInteger(bits) || bits > 2_147_483_647 || bits < -2_147_483_648)
    );
  if (isNonFiniteNumber(value, context)) return true;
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
  if (
    value.operator === "!" ||
    value.operator === "typeof" ||
    value.operator === "delete"
  )
    return Number.NaN;
  if (depth > 8) return undefined;
  const operand = unwrapJavaScriptExpression(value.argument).node;
  const number = unaryOperandNumber(operand, context, depth + 1);
  if (number === undefined) return undefined;
  if (value.operator === "-") return -number;
  if (value.operator === "+") return number;
  if (value.operator === "~") return ~number;
  return undefined;
};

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

const rejectsOpenModeLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  context: DataEffectTraversalContext,
  callbackForm: boolean,
): boolean => {
  if (
    t.isSpreadElement(node.arguments[0]) ||
    t.isSpreadElement(node.arguments[1])
  )
    return false;
  const mode = node.arguments[2];
  if (mode === undefined || t.isSpreadElement(mode)) return false;
  const value = unwrapJavaScriptExpression(mode).node;
  if (callbackForm && isFunctionValuedSyntax(value)) return false;
  if (t.isNullLiteral(value)) return false;
  const octal = t.isStringLiteral(value)
    ? value.value
    : t.isTemplateLiteral(value) && value.expressions.length === 0
      ? value.quasis[0]?.value.cooked
      : undefined;
  if (octal !== undefined && octal !== null) {
    if (!/^[0-7]+$/u.test(octal)) return true;
    const digits = octal.replace(/^0+/u, "");
    return digits.length > 11 || Number.parseInt(digits, 8) > 4_294_967_295;
  }
  const bits = staticFlagBits(value, context);
  if (bits !== undefined) {
    if (bits === null) return false;
    return !Number.isInteger(bits) || bits < 0 || bits > 4_294_967_295;
  }
  if (isNonFiniteNumber(value, context)) return true;
  return rejectsFlagOrModeLiteral(value);
};

const openFlagInFirstArgument = (reference: AcquisitionReference): boolean =>
  reference.method === "open" || reference.method === "openSync"
    ? reference.specifier === "fs" || reference.specifier === "fs/promises"
    : false;

const rejectsOpenCallbackLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
): boolean => {
  if (node.arguments.some((argument) => t.isSpreadElement(argument)))
    return false;
  if (node.arguments.length < 3)
    return rejectsSemanticEventListener(node.arguments[1]);
  if (!rejectsSemanticEventListener(node.arguments[2])) return false;
  return rejectsSemanticEventListener(node.arguments[3]);
};

const collectAcquisitions = (
  program: t.Program,
  context: DataEffectTraversalContext,
): {
  candidates: ResourceCandidate[];
  rejectedOpenCalls: ReadonlySet<t.Node>;
} => {
  const candidates: ResourceCandidate[] = [];
  const rejectedOpenCalls = new Set<t.Node>();
  traverseDataEffects(program, context, (node) => {
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return;
    const reference = acquisitionMethod(node.callee, context.state);
    if (reference === null) return;
    if (
      openFlagInFirstArgument(reference) &&
      reference.builtinAuthority !== "candidate"
    ) {
      const callbackForm =
        reference.specifier === "fs" && reference.method === "open";
      if (
        rejectsOpenPath(node, context.state) ||
        (callbackForm && rejectsOpenCallbackLiteral(node)) ||
        rejectsOpenFlagLiteral(node, context, callbackForm) ||
        rejectsOpenModeLiteral(node, context, callbackForm)
      ) {
        rejectedOpenCalls.add(node);
        return;
      }
    }
    candidates.push({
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
  return { candidates, rejectedOpenCalls };
};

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
  rejectedOpenCalls: ReadonlySet<t.Node>,
): JavaScriptSemanticResourceOperation[] => {
  const byBinding = new Map<string, ResourceCandidate[]>();
  for (const acquisition of acquisitions) {
    if (acquisition.resultBindingId === null) continue;
    appendToMapList(byBinding, acquisition.resultBindingId, acquisition);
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
            rejectedOpenCalls,
            context.state,
          )),
    );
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

const resourceInitializer = (node: t.Node) => {
  let value = unwrapJavaScriptExpression(node).node;
  let awaited = false;
  while (t.isAwaitExpression(value)) {
    awaited = true;
    value = unwrapJavaScriptExpression(value.argument).node;
  }
  return { value, awaited };
};

const mayReceiveFulfilledHandle = (
  binding: JavaScriptSemanticBindingState,
  acquisition: ResourceCandidate,
  knownAcquisitions: ReadonlySet<t.Node>,
  rejectedOpenCalls: ReadonlySet<t.Node>,
  state: JavaScriptSemanticAnalysisState,
): boolean =>
  [...binding.initializers, ...binding.referenceInitializers].some(
    ({ node, projection }) => {
      if (projection.length > 0) return true;
      const { value, awaited } = resourceInitializer(node);
      if (value === acquisition.node) return awaited;
      if (isNullishPlaceholder(value, state)) return false;
      return !knownAcquisitions.has(value) && !rejectedOpenCalls.has(value);
    },
  );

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
  if (isUnshadowedNonFiniteIdentifier(value, context.state)) return true;
  if (t.isUnaryExpression(value)) {
    if (value.operator === "!" || value.operator === "delete") return true;
    const number = unaryOperandNumber(value, context, 0);
    return number !== undefined && !isValidSocketPortNumber(number);
  }
  return false;
};

const TLS_PROTOCOL_VERSIONS = new Set([
  "TLSv1",
  "TLSv1.1",
  "TLSv1.2",
  "TLSv1.3",
]);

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

const rejectsTlsProtocolVersionLiteral = (
  node: t.CallExpression | t.OptionalCallExpression,
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
): boolean => {
  if (specifier !== "tls") return false;
  const effective = socketOptionReader(node, specifier, state);
  if (effective === undefined) return false;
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
    if (isNullishPlaceholder(read, state)) return false;
    if (t.isStringLiteral(read)) return !TLS_PROTOCOL_VERSIONS.has(read.value);
    if (t.isTemplateLiteral(read) && read.expressions.length === 0) {
      const cooked = read.quasis[0]?.value.cooked;
      if (cooked === null || cooked === undefined) return false;
      return !TLS_PROTOCOL_VERSIONS.has(cooked);
    }
    if (t.isUnaryExpression(read)) return read.operator !== "void";
    if (isUnshadowedNonFiniteIdentifier(read, state)) return true;
    if (readExactJavaScriptLiteral(read).found) return true;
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

const TLS_SECURE_PROTOCOLS = new Set(
  ["TLS", "TLSv1", "TLSv1_1", "TLSv1_2", "SSLv23"].flatMap((family) => [
    `${family}_method`,
    `${family}_client_method`,
    `${family}_server_method`,
  ]),
);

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
    return first.operator === "typeof";
  }
  return true;
};

const socketIgnoresTcpOptions = (
  effective: (member: string) => t.Node | "unknown" | undefined,
  specifier: string,
  state: JavaScriptSemanticAnalysisState,
  node: t.CallExpression | t.OptionalCallExpression,
): boolean => {
  const falsy = (value: t.Node) =>
    isNullishPlaceholder(value, state) ||
    staticJavaScriptTruthiness(value) === false;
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
    return (
      path === undefined ||
      isNullishPlaceholder(unwrapJavaScriptExpression(path).node, context.state)
    );
  }
  return rejectsSocketPortOptionValue(port, context);
};

const socketPortInFirstArgument = (
  candidate: Pick<AcquisitionReference, "specifier">,
): boolean => candidate.specifier === "net" || candidate.specifier === "tls";
