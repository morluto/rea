import {
  constInitializer,
  createExpressionUnwrapper,
  findBinding,
  isModuleExport,
  isVitestExport,
  propertyName,
  unwrap,
} from "../bindings.mjs";

const isVitestMethod = (sourceCode, callee, receiver, method) => {
  const member = unwrap(callee);
  return (
    member?.type === "MemberExpression" &&
    propertyName(member) === method &&
    isVitestExport(sourceCode, member.object, receiver)
  );
};

const keyName = (property) => {
  if (!property.computed) return property.key.name ?? property.key.value;
  return property.key.type === "Literal" ? property.key.value : undefined;
};

const explicitTimeout = (options) => {
  if (options === undefined) return undefined;
  if (options.type !== "ObjectExpression") return options;
  return options.properties.find(
    (property) =>
      property.type === "SpreadElement" ||
      (property.type === "Property" &&
        (property.computed && property.key.type !== "Literal"
          ? true
          : keyName(property) === "timeout")),
  );
};

const unwrapValue = createExpressionUnwrapper(
  "ChainExpression",
  "TSAsExpression",
  "TSNonNullExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
);

const isEventWait = (sourceCode, call) =>
  call?.type === "CallExpression" &&
  call.arguments.length >= 3 &&
  (isModuleExport(sourceCode, call.callee, "node:events", "once") ||
    isModuleExport(sourceCode, call.callee, "events", "once"));

const onlyEventOptions = (sourceCode, variable) =>
  variable.references.every(({ init, identifier }) => {
    if (init) return true;
    let call = identifier.parent;
    while (unwrapValue(call) === identifier) call = call.parent;
    return (
      isEventWait(sourceCode, call) &&
      unwrapValue(call.arguments[2]) === identifier
    );
  });

const resolvedValue = (sourceCode, expression) => {
  const node = unwrapValue(expression);
  if (node?.type !== "Identifier") return node;
  const variable = findBinding(sourceCode, node);
  const value = unwrapValue(constInitializer(variable));
  if (
    value?.type === "ObjectExpression" &&
    !onlyEventOptions(sourceCode, variable)
  )
    return;
  return value;
};

const eventSignal = (sourceCode, expression) => {
  const options = resolvedValue(sourceCode, expression);
  if (options?.type !== "ObjectExpression") return;
  for (let i = options.properties.length - 1; i >= 0; i--) {
    const property = options.properties[i];
    if (property.type !== "Property") return;
    const name = keyName(property);
    if (name === undefined) return;
    if (name === "signal") return resolvedValue(sourceCode, property.value);
  }
};

const fixedEventTimeout = (sourceCode, call) => {
  if (!isEventWait(sourceCode, call)) return;
  const timeout = eventSignal(sourceCode, call.arguments[2]);
  if (timeout?.type !== "CallExpression") return;
  const callee = unwrap(timeout.callee);
  if (
    callee?.type !== "MemberExpression" ||
    propertyName(callee) !== "timeout" ||
    callee.object.type !== "Identifier" ||
    callee.object.name !== "AbortSignal" ||
    findBinding(sourceCode, callee.object)?.defs.length
  )
    return;
  const delay = resolvedValue(sourceCode, timeout.arguments[0]);
  if (delay?.type === "Literal" && typeof delay.value === "number")
    return timeout;
};

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Keep test wait deadlines owned by the project test deadline policy.",
    },
    schema: [],
    messages: {
      eventTimeout:
        "Use AbortSignal.timeout(testWaitDeadline()) for Node event waits. Import testWaitDeadline from tests/support/testWait.ts.",
      viWaitFor:
        "vi.waitFor defaults to a one-second host-speed guess; use waitFor from tests/support/testWait.ts, which the test deadline policy bounds.",
      pollTimeout:
        "The project owns expect.poll's deadline; remove this timeout. When promptness is the behavior under test, assert elapsed time or order the condition before a release gate instead.",
    },
  },
  create(context) {
    const sourceCode = context.sourceCode;
    return {
      CallExpression(node) {
        if (isVitestMethod(sourceCode, node.callee, "vi", "waitFor")) {
          context.report({ node, messageId: "viWaitFor" });
          return;
        }
        const eventTimeout = fixedEventTimeout(sourceCode, node);
        if (eventTimeout !== undefined) {
          context.report({ node: eventTimeout, messageId: "eventTimeout" });
          return;
        }
        if (!isVitestMethod(sourceCode, node.callee, "expect", "poll")) return;
        const timeout = explicitTimeout(node.arguments[1]);
        if (timeout !== undefined)
          context.report({ node: timeout, messageId: "pollTimeout" });
      },
    };
  },
};
